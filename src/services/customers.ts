import type { InferSelectModel } from 'drizzle-orm';
import { and, eq, ilike, or, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type {
  CustomerLookupInput,
  CustomerRegistrationInput,
} from '@/libs/validation/customer';
import {
  customersSchema,
} from '@/models/Schema';
import { normalizeToE164 } from '@/utils/phone';
import { toNamecase } from '@/utils/namecase';

export type CustomerRecord = InferSelectModel<typeof customersSchema>;

/**
 * Normalizes phone number to E.164 format if it's not already
 * If phone is already in E.164 format, returns as-is
 */
function normalizePhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  
  // If already in E.164 format (starts with +), return as-is
  if (phone.trim().startsWith('+')) {
    return phone.trim();
  }
  
  // Otherwise, try to normalize (requires phone code which we don't have here)
  // For now, return as-is if not E.164 - frontend should send E.164
  return phone.trim() || null;
}

export async function upsertCustomer(
  input: CustomerRegistrationInput,
): Promise<{ customer: CustomerRecord }> {
  const timestamp = new Date();

  // Normalize phone to E.164 format
  const normalizedPhone = normalizePhone(input.phone);

  // First, try to find an existing customer by email or phone
  // If both email and phone are provided, require BOTH to match (AND logic)
  // Otherwise, match by whichever is provided (OR logic)
  // This prevents matching the wrong customer when only one field matches
  // Note: Email comparison must be case-insensitive to match the unique constraint (LOWER(email))
  let existingCustomer: CustomerRecord | null = null;
  
  if (input.email && normalizedPhone) {
    // Both email and phone provided: require BOTH to match the same customer (AND logic)
    const [found] = await db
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
    existingCustomer = found ?? null;
  } else if (input.email) {
    // Only email provided: match by email
    const [found] = await db
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.organizationId, input.organizationId),
          sql`LOWER(${customersSchema.email}) = LOWER(${input.email})`,
        ),
      )
      .limit(1);
    existingCustomer = found ?? null;
  } else if (normalizedPhone) {
    // Only phone provided: match by phone
    const [found] = await db
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.organizationId, input.organizationId),
          eq(customersSchema.phone, normalizedPhone),
        ),
      )
      .limit(1);
    existingCustomer = found ?? null;
  }

  if (existingCustomer) {
    // Only update customer name if it's empty or a placeholder
    // This prevents overwriting existing customer names when creating new bookings
    const namecasedName = toNamecase(input.name);
    const currentName = existingCustomer.name?.trim() || '';
    const isPlaceholderName = currentName.length === 0 
      || currentName.toLowerCase() === 'unknown' 
      || currentName.toLowerCase() === 'guest';
    
    const [updated] = await db
      .update(customersSchema)
      .set({
        // Only update name if current name is empty or placeholder
        name: isPlaceholderName ? namecasedName : existingCustomer.name,
        phone: normalizedPhone ?? existingCustomer.phone,
        email: input.email ?? existingCustomer.email,
        updatedAt: timestamp,
      })
      .where(eq(customersSchema.id, existingCustomer.id))
      .returning();

    if (!updated) {
      throw new Error('Failed to update customer');
    }

    return { customer: updated };
  }

  // No existing customer found, insert new one
  // Use conflict resolution based on what we have
  const namecasedName = toNamecase(input.name);
  const insertValues = {
    organizationId: input.organizationId,
    name: namecasedName,
    phone: normalizedPhone,
    email: input.email ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  const query = normalizedPhone
    ? db
      .insert(customersSchema)
      .values(insertValues)
      .onConflictDoUpdate({
        target: [customersSchema.organizationId, customersSchema.phone],
        set: {
          name: namecasedName,
          phone: normalizedPhone,
          email: input.email ?? null,
          updatedAt: timestamp,
        },
      })
    : input.email
      ? db
        .insert(customersSchema)
        .values(insertValues)
        .onConflictDoUpdate({
          target: [customersSchema.organizationId, customersSchema.email],
          set: {
            name: namecasedName,
            phone: normalizedPhone,
            email: input.email ?? null,
            updatedAt: timestamp,
          },
        })
      : db.insert(customersSchema).values(insertValues);

  const [customer] = await query.returning();

  if (!customer) {
    throw new Error('Failed to create customer');
  }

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

export interface SearchCustomersInput {
  organizationId: number;
  query: string;
  limit?: number;
}

export interface SearchCustomersResult {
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
}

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
