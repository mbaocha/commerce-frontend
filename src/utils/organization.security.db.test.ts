import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { Client } from 'pg';
import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { saveOrganization } from '@/app/actions/organization';
import { seedTestAppointmentData } from '@/app/actions/seed-test-data';
import { POST as checkout } from '@/app/api/stripe/create-checkout-session/route';
import { db } from '@/libs/DB';
import { bookingsSchema, organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

import { getOrganization } from './organization';

const auth = vi.hoisted(() => vi.fn());
// Business creation reads the provider's customer restriction and needs the identity digest key.
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ users: { getUser: async () => ({ publicMetadata: {} }) } }) }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER;
// Fixture setup/teardown runs as the privileged fixture role; code under test keeps dcart_app.
const fixture = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: process.env.DB_NAME });
const removeOrganizations = (ids: number[]) => fixture.query('DELETE FROM organizations WHERE id = ANY($1::int[])', [ids]);

describe.skipIf(!isolated)('Commerce organization authorization', () => {
  beforeAll(async () => {
    vi.stubEnv('CUSTOMER_IDENTITY_KEY_ID', 'k1');
    vi.stubEnv('CUSTOMER_IDENTITY_DIGEST_KEY', Buffer.alloc(32, 1).toString('base64url'));
    await fixture.connect();
  });

  afterAll(() => fixture.end());

  it('requires the active tenant and live membership with distinct owners', async () => {
    const actor = `operator_${randomUUID()}`;
    const owner = () => randomUUID();
    const [first, second, unowned] = await db.insert(organizationsSchema).values([
      { userId: owner(), businessName: 'First', clerkOrgId: `org_${randomUUID()}` },
      { userId: owner(), businessName: 'Second', clerkOrgId: `org_${randomUUID()}` },
      { userId: 'someone-else', businessName: 'Unowned', clerkOrgId: `org_${randomUUID()}` },
    ]).returning();
    try {
      await db.insert(organizationMembersSchema).values([
        { organizationId: first!.id, clerkUserId: actor, role: 'owner' },
        { organizationId: second!.id, clerkUserId: actor, role: 'owner' },
        // Another user's live membership must never admit this actor to the tenant.
        { organizationId: unowned!.id, clerkUserId: `other_${randomUUID()}`, role: 'owner' },
      ]);
      auth.mockResolvedValue({ userId: actor, orgId: first!.clerkOrgId });

      expect((await getOrganization())?.id).toBe(first!.id);

      auth.mockResolvedValue({ userId: actor, orgId: second!.clerkOrgId });

      expect((await getOrganization())?.id).toBe(second!.id);

      auth.mockResolvedValue({ userId: actor, orgId: unowned!.clerkOrgId });

      expect(await getOrganization()).toBeNull();

      auth.mockResolvedValue({ userId: actor });

      expect(await getOrganization()).toBeNull();

      await fixture.query('DELETE FROM organization_members WHERE organization_id = $1', [first!.id]);
      auth.mockResolvedValue({ userId: actor, orgId: first!.clerkOrgId });

      expect(await getOrganization()).toBeNull();
    } finally {
      await removeOrganizations([first!.id, second!.id, unowned!.id]);
    }
  });

  it('allows first-tenant onboarding while rejecting an unlinked Clerk actor without create authority', async () => {
    const actor = `operator_${randomUUID()}`;
    const active = `org_${randomUUID()}`;
    const form = new FormData();
    form.set('businessName', 'Onboarding fixture');
    form.set('businessType', 'company');
    form.set('businessCategoryId', 'salon');
    form.set('country', 'GB');
    form.set('timezone', 'Europe/London');
    const organizations = () => db.select().from(organizationsSchema)
      .where(eq(organizationsSchema.userId, actor));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      auth.mockResolvedValue({ userId: actor, orgId: active, orgRole: 'org:member' });

      expect(await saveOrganization(form)).toMatchObject({ success: false });
      expect(await organizations()).toEqual([]);

      auth.mockResolvedValue({ userId: actor, orgId: active, orgRole: 'org:admin' });

      expect(await saveOrganization(form)).toMatchObject({ success: true });
      expect(await organizations()).toMatchObject([{ clerkOrgId: active }]);
      expect(await getOrganization()).toMatchObject({ userId: actor, clerkOrgId: active });
    } finally {
      log.mockRestore();
      error.mockRestore();
      await fixture.query('DELETE FROM organizations WHERE user_id = $1', [actor]);
    }
  });

  it('applies a profile patch only to the matching tenant and preserves other persisted fields with distinct owners', async () => {
    const actor = `profile_${randomUUID()}`;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [target, other] = await db.insert(organizationsSchema).values([
      {
        userId: actor,
        clerkOrgId: `org_${randomUUID()}`,
        businessType: 'company',
        businessName: 'Profile fixture',
        businessCategoryId: 'dental',
        businessAddress: 'Synthetic address',
        businessPhone: '+447700900123',
        businessAbout: 'Original description',
        country: 'GB',
        timezone: 'Europe/London',
        onboardingCompletedAt: new Date(),
      },
      { userId: randomUUID(), clerkOrgId: `org_${randomUUID()}`, businessName: 'Other profile' },
    ]).returning();
    try {
      await db.insert(organizationMembersSchema).values([
        { organizationId: target!.id, clerkUserId: actor, role: 'owner' },
        { organizationId: other!.id, clerkUserId: actor, role: 'owner' },
      ]);
      auth.mockResolvedValue({ userId: actor, orgId: target!.clerkOrgId });
      const patch = new FormData();
      patch.set('businessAbout', 'New description');
      patch.set('businessName', 'Forged business name');
      patch.set('country', 'US');
      patch.set('businessCategoryId', 'car_service');

      expect(await saveOrganization(patch, other!.id)).toMatchObject({ success: false });
      expect(await saveOrganization(patch)).toMatchObject({ success: false });
      expect(await saveOrganization(patch, target!.id)).toMatchObject({
        success: true,
        data: {
          businessName: target!.businessName,
          businessCategoryId: 'dental',
          country: 'GB',
          timezone: 'Europe/London',
          businessAddress: 'Synthetic address',
          businessPhone: '+447700900123',
          businessAbout: 'New description',
        },
      });

      const clear = new FormData();
      clear.set('businessPhone', '');

      expect(await saveOrganization(clear, target!.id)).toMatchObject({ success: true });

      const [saved] = await db.select().from(organizationsSchema).where(eq(organizationsSchema.id, target!.id));

      expect(saved).toMatchObject({
        businessPhone: '',
        businessAbout: 'New description',
        businessName: target!.businessName,
        businessCategoryId: target!.businessCategoryId,
        country: target!.country,
        timezone: target!.timezone,
        businessAddress: target!.businessAddress,
      });

      const [untouched] = await db.select().from(organizationsSchema).where(eq(organizationsSchema.id, other!.id));

      expect(untouched).toEqual(other);
    } finally {
      error.mockRestore();
      await removeOrganizations([target!.id, other!.id]);
    }
  });

  it('denies an ambiguous owner before Stripe dispatch but permits genuine pre-tenant checkout', async () => {
    const actor = `operator_${randomUUID()}`;
    const firstTime = `new_${randomUUID()}`;
    // UNIQUE(user_id) forbids two owned rows; an owned tenant whose Clerk link has no live membership,
    // and a membership-only actor, are the release-schema states that leave the actor without a resolvable tenant.
    const member = `member_${randomUUID()}`;
    const [first, second] = await db.insert(organizationsSchema).values([
      { userId: actor, businessName: 'First', clerkOrgId: `org_${randomUUID()}` },
      { userId: randomUUID(), businessName: 'Second', clerkOrgId: `org_${randomUUID()}` },
    ]).returning();
    const stripe = new Stripe('sk_test_checkout_fixture');
    const price = vi.spyOn(Object.getPrototypeOf(stripe.prices), 'retrieve').mockResolvedValue({ id: 'price_Fixture', currency: 'gbp', active: true, livemode: false, recurring: { interval: 'month', interval_count: 1 } });
    const create = vi.spyOn(Object.getPrototypeOf(stripe.checkout.sessions), 'create')
      .mockResolvedValue({ id: 'cs_checkout_fixture', url: 'https://example.test/checkout' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const request = () => new Request('http://localhost/checkout', {
      method: 'POST',
      body: JSON.stringify({ plan: 'basic', priceId: 'price_Fixture' }),
    });
    try {
      await db.insert(organizationMembersSchema).values([
        { organizationId: second!.id, clerkUserId: member, role: 'admin' },
        // Another user's membership on the actor's owned tenant must not stand in for the actor's own.
        { organizationId: first!.id, clerkUserId: `other_${randomUUID()}`, role: 'admin' },
      ]);
      vi.stubEnv('NEXT_PUBLIC_STRIPE_PRICES', 'basic-gbp=price_Fixture');
      auth.mockResolvedValue({ userId: actor });

      expect((await checkout(request())).status).toBe(403);
      expect(price).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();

      auth.mockResolvedValue({ userId: member });

      expect((await checkout(request())).status).toBe(403);
      expect(price).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();

      auth.mockResolvedValue({ userId: firstTime });

      expect((await checkout(request())).status).toBe(200);
      expect(create).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ metadata: { userId: firstTime, plan: 'basic' } }));
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await removeOrganizations([first!.id, second!.id]);
    }
  });

  it('retains the local development seeder only for the current fixture owner', async () => {
    const tenants: number[] = [];
    const { payload } = await createServiceBookingDbFixture(tenants);
    const [organization] = await db.select().from(organizationsSchema)
      .where(eq(organizationsSchema.id, payload.organizationId));
    const getBookings = () => db.select().from(bookingsSchema)
      .where(eq(bookingsSchema.organizationId, organization!.id));
    vi.stubEnv('NODE_ENV', 'development');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      auth.mockResolvedValue({ userId: 'foreign_dev_fixture' });

      expect(await seedTestAppointmentData()).toMatchObject({ success: false });
      expect(await getBookings()).toEqual([]);

      auth.mockResolvedValue({ userId: organization!.userId });

      expect(await seedTestAppointmentData()).toMatchObject({ success: true });

      const seeded = await getBookings();

      expect(seeded.length).toBeGreaterThan(0);

      vi.stubEnv('NODE_ENV', 'production');

      expect(await seedTestAppointmentData()).toMatchObject({ success: false });
      expect(await getBookings()).toEqual(seeded);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await removeOrganizations(tenants);
    }
  });
});
