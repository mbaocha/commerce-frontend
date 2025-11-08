import type { InferSelectModel } from 'drizzle-orm';
import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type {
  CustomerLookupInput,
  CustomerRegistrationInput,
} from '@/libs/validation/customer';
import {
  customersSchema,
} from '@/models/Schema';

export type CustomerRecord = InferSelectModel<typeof customersSchema>;

export async function upsertCustomer(
  input: CustomerRegistrationInput,
): Promise<{ customer: CustomerRecord }> {
  const timestamp = new Date();

  const insertValues = {
    organizationId: input.organizationId,
    name: input.name,
    phone: input.phone ?? null,
    email: input.email ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  const query = input.phone
    ? db
      .insert(customersSchema)
      .values(insertValues)
      .onConflictDoUpdate({
        target: [customersSchema.organizationId, customersSchema.phone],
        set: {
          name: input.name,
          phone: input.phone ?? null,
          email: input.email ?? null,
          updatedAt: timestamp,
        },
      })
    : db
      .insert(customersSchema)
      .values(insertValues)
      .onConflictDoUpdate({
        target: [customersSchema.organizationId, customersSchema.email],
        set: {
          name: input.name,
          phone: input.phone ?? null,
          email: input.email ?? null,
          updatedAt: timestamp,
        },
      });

  const [customer] = await query.returning();

  return { customer };
}

export async function getCustomerByContact(
  input: CustomerLookupInput,
): Promise<CustomerRecord | null> {
  const where = input.phone
    ? and(
      eq(customersSchema.organizationId, input.organizationId),
      eq(customersSchema.phone, input.phone),
    )
    : and(
      eq(customersSchema.organizationId, input.organizationId),
      eq(customersSchema.email, input.email!),
    );

  const [customer] = await db
    .select()
    .from(customersSchema)
    .where(where)
    .limit(1);

  return customer ?? null;
}
