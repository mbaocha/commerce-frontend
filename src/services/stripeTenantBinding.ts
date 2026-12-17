import { and, eq, ne, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';

/** Establish a tenant's account once. The owning caller authorizes provisioning. */
export async function establishStripeConnectAccount(
  organizationId: number,
  createAccount: () => Promise<{ id: string }>,
): Promise<string> {
  return db.transaction(async (tx) => {
    const [organization] = await tx.select({ accountId: organizationsSchema.stripeConnectAccountId })
      .from(organizationsSchema)
      .where(eq(organizationsSchema.id, organizationId))
      .limit(1)
      .for('update');
    if (!organization) {
      throw new Error('Organization not found');
    }
    if (organization.accountId) {
      return organization.accountId;
    }

    const account = await createAccount();
    await tx.update(organizationsSchema).set({
      stripeConnectAccountId: account.id,
      stripeConnectAccountStatus: 'pending',
      updatedAt: new Date(),
    }).where(eq(organizationsSchema.id, organizationId));
    return account.id;
  });
}

export async function lockStripeBillingCustomer(
  transaction: Pick<typeof db, 'execute'>,
  customerId: string,
): Promise<void> {
  await transaction.execute(sql`
    SELECT pg_advisory_xact_lock(hashtext('stripe:billing-customer'), hashtext(${customerId}))
  `);
}

export async function hasConflictingStripeCustomerBinding(
  organizationId: number,
  customerId: string,
  reader: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  const [other] = await reader.select({ id: organizationsSchema.id })
    .from(organizationsSchema)
    .where(and(
      eq(organizationsSchema.stripeCustomerId, customerId),
      ne(organizationsSchema.id, organizationId),
    ))
    .limit(1);
  return Boolean(other);
}

export async function uniqueStripeConnectTenantId(accountId: string): Promise<number | null> {
  const rows = await db.select({ id: organizationsSchema.id }).from(organizationsSchema)
    .where(eq(organizationsSchema.stripeConnectAccountId, accountId)).limit(2);
  return rows.length === 1 ? rows[0]?.id ?? null : null;
}

export async function stripeSubscriptionTenant(
  subscriptionId: string,
  customerId: string,
  allowHistorical: boolean,
) {
  let rows = await db.select().from(organizationsSchema)
    .where(eq(organizationsSchema.stripeSubscriptionId, subscriptionId)).limit(2);
  if (!rows.length && allowHistorical) {
    rows = await db.select().from(organizationsSchema)
      .where(eq(organizationsSchema.stripeCustomerId, customerId)).limit(2);
  }
  const tenant = rows[0];
  if (rows.length !== 1 || !tenant
    || (tenant.stripeCustomerId && tenant.stripeCustomerId !== customerId)
    || await hasConflictingStripeCustomerBinding(tenant.id, customerId)) {
    return null;
  }
  return tenant;
}
