import type { InferSelectModel } from 'drizzle-orm';
import { and, eq, ilike, or, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type {
  CustomerCreationInput,
  CustomerLookupInput,
  CustomerRegistrationInput,
} from '@/libs/validation/customer';
import {
  customersSchema,
} from '@/models/Schema';
import { toNamecase } from '@/utils/namecase';

export type CustomerRecord = InferSelectModel<typeof customersSchema>;

/**
 * Normalizes phone number to E.164 format if it's not already
 * If phone is already in E.164 format, returns as-is
 */
function normalizePhone(phone: string | null | undefined): string | null {
  if (!phone) {
    return null;
  }

  // If already in E.164 format (starts with +), return as-is
  if (phone.trim().startsWith('+')) {
    return phone.trim();
  }

  // Otherwise, try to normalize (requires phone code which we don't have here)
  // For now, return as-is if not E.164 - frontend should send E.164
  return phone.trim() || null;
}

// Let the tenant-scoped phone and lower(email) unique indexes arbitrate
// concurrent attempts. Never select, return or modify a conflicting record.
export async function createCustomerOnly(input: CustomerCreationInput) {
  const [created] = await db.insert(customersSchema).values({
    organizationId: input.organization_id,
    name: input.name,
    phone: input.phone,
    email: input.email,
  }).onConflictDoNothing().returning();
  return created;
}

export async function upsertCustomer(
  input: CustomerRegistrationInput,
  executor: Pick<typeof db, 'select' | 'update' | 'insert'> = db,
): Promise<{ customer: CustomerRecord }> {
  const timestamp = new Date();

  // Normalize phone to E.164 format
  const normalizedPhone = normalizePhone(input.phone);

  // Customer matching logic with priority order:
  // 1. AND match (both email and phone) → return
  // 2. Email match → update phone if needed → return
  // 3. Phone match → update email if needed → return
  // 4. Neither exists → insert new
  // Note: Email comparison must be case-insensitive to match the unique constraint (LOWER(email))

  const namecasedName = toNamecase(input.name);

  // Step 1: Check for AND match (both email and phone match the same customer)
  if (input.email && normalizedPhone) {
    const [andMatch] = await executor
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.organizationId, input.organizationId),
          sql`LOWER(${customersSchema.email}) = LOWER(${input.email})`,
          eq(customersSchema.phone, normalizedPhone),
        ),
      )
      .limit(1);

    if (andMatch) {
      // Both match - update name if needed and return
      const currentName = andMatch.name?.trim() || '';
      const isPlaceholderName = currentName.length === 0
        || currentName.toLowerCase() === 'unknown'
        || currentName.toLowerCase() === 'guest';

      if (isPlaceholderName) {
        const [updated] = await executor
          .update(customersSchema)
          .set({
            name: namecasedName,
            updatedAt: timestamp,
          })
          .where(eq(customersSchema.id, andMatch.id))
          .returning();

        if (!updated) {
          throw new Error('Failed to update customer');
        }
        return { customer: updated };
      }

      return { customer: andMatch };
    }

    // Step 2: AND match failed, check for email match
    const [emailMatch] = await executor
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.organizationId, input.organizationId),
          sql`LOWER(${customersSchema.email}) = LOWER(${input.email})`,
        ),
      )
      .limit(1);

    if (emailMatch) {
      // Email exists - update phone if it's different
      const currentName = emailMatch.name?.trim() || '';
      const isPlaceholderName = currentName.length === 0
        || currentName.toLowerCase() === 'unknown'
        || currentName.toLowerCase() === 'guest';

      const needsPhoneUpdate = emailMatch.phone !== normalizedPhone;
      const needsNameUpdate = isPlaceholderName;

      if (needsPhoneUpdate || needsNameUpdate) {
        const [updated] = await executor
          .update(customersSchema)
          .set({
            name: needsNameUpdate ? namecasedName : emailMatch.name,
            phone: normalizedPhone,
            updatedAt: timestamp,
          })
          .where(eq(customersSchema.id, emailMatch.id))
          .returning();

        if (!updated) {
          throw new Error('Failed to update customer');
        }
        return { customer: updated };
      }

      return { customer: emailMatch };
    }

    // Step 3: Email match failed, check for phone match
    const [phoneMatch] = await executor
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.organizationId, input.organizationId),
          eq(customersSchema.phone, normalizedPhone),
        ),
      )
      .limit(1);

    if (phoneMatch) {
      // Phone exists - update email if it's different
      const currentName = phoneMatch.name?.trim() || '';
      const isPlaceholderName = currentName.length === 0
        || currentName.toLowerCase() === 'unknown'
        || currentName.toLowerCase() === 'guest';

      const needsEmailUpdate = phoneMatch.email?.toLowerCase() !== input.email.toLowerCase();
      const needsNameUpdate = isPlaceholderName;

      if (needsEmailUpdate || needsNameUpdate) {
        const [updated] = await executor
          .update(customersSchema)
          .set({
            name: needsNameUpdate ? namecasedName : phoneMatch.name,
            email: input.email,
            updatedAt: timestamp,
          })
          .where(eq(customersSchema.id, phoneMatch.id))
          .returning();

        if (!updated) {
          throw new Error('Failed to update customer');
        }
        return { customer: updated };
      }

      return { customer: phoneMatch };
    }

    // Step 4: Neither email nor phone exists - insert new customer
    const insertValues = {
      organizationId: input.organizationId,
      name: namecasedName,
      phone: normalizedPhone,
      email: input.email,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const [newCustomer] = await executor
      .insert(customersSchema)
      .values(insertValues)
      .returning();

    if (!newCustomer) {
      throw new Error('Failed to create customer');
    }

    return { customer: newCustomer };
  }

  // Handle cases where only email or only phone is provided
  if (input.email) {
    // Only email provided
    const [emailMatch] = await executor
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.organizationId, input.organizationId),
          sql`LOWER(${customersSchema.email}) = LOWER(${input.email})`,
        ),
      )
      .limit(1);

    if (emailMatch) {
      // Email exists - update name if needed, phone if provided
      const currentName = emailMatch.name?.trim() || '';
      const isPlaceholderName = currentName.length === 0
        || currentName.toLowerCase() === 'unknown'
        || currentName.toLowerCase() === 'guest';

      const needsPhoneUpdate = normalizedPhone && emailMatch.phone !== normalizedPhone;
      const needsNameUpdate = isPlaceholderName;

      if (needsPhoneUpdate || needsNameUpdate) {
        const [updated] = await executor
          .update(customersSchema)
          .set({
            name: needsNameUpdate ? namecasedName : emailMatch.name,
            phone: normalizedPhone ?? emailMatch.phone,
            updatedAt: timestamp,
          })
          .where(eq(customersSchema.id, emailMatch.id))
          .returning();

        if (!updated) {
          throw new Error('Failed to update customer');
        }
        return { customer: updated };
      }

      return { customer: emailMatch };
    }

    // Email doesn't exist - insert new customer
    const insertValues = {
      organizationId: input.organizationId,
      name: namecasedName,
      phone: normalizedPhone,
      email: input.email,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const [newCustomer] = await executor
      .insert(customersSchema)
      .values(insertValues)
      .returning();

    if (!newCustomer) {
      throw new Error('Failed to create customer');
    }

    return { customer: newCustomer };
  }

  if (normalizedPhone) {
    // Only phone provided
    const [phoneMatch] = await executor
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.organizationId, input.organizationId),
          eq(customersSchema.phone, normalizedPhone),
        ),
      )
      .limit(1);

    if (phoneMatch) {
      // Phone exists - update name if needed, email if provided
      const currentName = phoneMatch.name?.trim() || '';
      const isPlaceholderName = currentName.length === 0
        || currentName.toLowerCase() === 'unknown'
        || currentName.toLowerCase() === 'guest';

      const needsEmailUpdate = input.email && phoneMatch.email?.toLowerCase() !== input.email.toLowerCase();
      const needsNameUpdate = isPlaceholderName;

      if (needsEmailUpdate || needsNameUpdate) {
        const [updated] = await executor
          .update(customersSchema)
          .set({
            name: needsNameUpdate ? namecasedName : phoneMatch.name,
            email: input.email ?? phoneMatch.email,
            updatedAt: timestamp,
          })
          .where(eq(customersSchema.id, phoneMatch.id))
          .returning();

        if (!updated) {
          throw new Error('Failed to update customer');
        }
        return { customer: updated };
      }

      return { customer: phoneMatch };
    }

    // Phone doesn't exist - insert new customer
    const insertValues = {
      organizationId: input.organizationId,
      name: namecasedName,
      phone: normalizedPhone,
      email: input.email ?? null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const [newCustomer] = await executor
      .insert(customersSchema)
      .values(insertValues)
      .returning();

    if (!newCustomer) {
      throw new Error('Failed to create customer');
    }

    return { customer: newCustomer };
  }

  // Neither email nor phone provided - insert new customer with name only
  const insertValues = {
    organizationId: input.organizationId,
    name: namecasedName,
    phone: null,
    email: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  const [newCustomer] = await executor
    .insert(customersSchema)
    .values(insertValues)
    .returning();

  if (!newCustomer) {
    throw new Error('Failed to create customer');
  }

  return { customer: newCustomer };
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

export type UpdateCustomerNameInput = {
  organizationId: number;
  customerId: number;
  name: string;
};

/**
 * Update an existing customer's name, scoped to organization.
 * Never matches or writes by customer ID alone. Never inserts.
 */
export async function updateCustomerName(
  input: UpdateCustomerNameInput,
): Promise<CustomerRecord | null> {
  const name = toNamecase(input.name);
  const scopedWhere = and(
    eq(customersSchema.id, input.customerId),
    eq(customersSchema.organizationId, input.organizationId),
  );

  const [existing] = await db
    .select()
    .from(customersSchema)
    .where(scopedWhere)
    .limit(1);

  if (!existing) {
    return null;
  }

  if (existing.name === name) {
    return existing;
  }

  const timestamp = new Date();
  const [updated] = await db
    .update(customersSchema)
    .set({
      name,
      updatedAt: timestamp,
    })
    .where(scopedWhere)
    .returning();

  return updated ?? null;
}

export type SearchCustomersInput = {
  organizationId: number;
  query: string;
  limit?: number;
};

export type SearchCustomersResult = {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  dob: Date | string | null;
  meta: {
    address?: string;
    idType?: 'passport' | 'national_id' | 'driver_license' | 'voter_id' | 'other';
    idNumber?: string;
    idNotes?: string;
  } | null;
  createdAt: Date;
  updatedAt: Date;
};

export async function searchCustomers(
  input: SearchCustomersInput,
): Promise<SearchCustomersResult[]> {
  const query = input.query.trim();
  if (!query) {
    return [];
  }

  const searchTerm = `%${query}%`;
  const limit = input.limit ?? 20;

  const conditions = [
    eq(customersSchema.organizationId, input.organizationId),
    or(
      ilike(customersSchema.name, searchTerm),
      ilike(customersSchema.email, searchTerm),
      ilike(customersSchema.phone, searchTerm),
    )!,
  ];

  const results = await db
    .select({
      id: customersSchema.id,
      name: customersSchema.name,
      email: customersSchema.email,
      phone: customersSchema.phone,
      dob: customersSchema.dob,
      meta: customersSchema.meta,
      createdAt: customersSchema.createdAt,
      updatedAt: customersSchema.updatedAt,
    })
    .from(customersSchema)
    .where(and(...conditions))
    .orderBy(customersSchema.name)
    .limit(limit);

  return results.map(row => ({
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    dob: row.dob,
    meta: (row.meta ?? {}) as SearchCustomersResult['meta'],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}
