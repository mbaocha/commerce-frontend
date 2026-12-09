'use server';

import { auth } from '@clerk/nextjs/server';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import {
  inspectPublication,
  inspectPublicationAuthoring,
  PublicationError,
  publicationDocument,
  validatePublication,
  writePublication,
} from '@/services/organizationEntityPublication';

const revisionSchema = z.string().uuid().nullable();
let publisher: typeof db | undefined;

function publicationExecutor() {
  const connectionString = process.env.DIALOGCART_OWNER_PUBLICATION_DATABASE_URL;
  if (!connectionString) {
    throw new PublicationError('validator', 'Booking requirements publication is currently unavailable');
  }
  publisher ??= drizzle(new Pool({ connectionString, max: 3, connectionTimeoutMillis: 5000 }));
  return publisher;
}

async function authorizedOwner() {
  const { userId, orgId } = await auth();
  if (!userId || !orgId) {
    throw new PublicationError('forbidden', 'Select an organization you own to manage booking requirements.');
  }
  const [owner] = await db.select({ id: organizationsSchema.id })
    .from(organizationsSchema).innerJoin(organizationMembersSchema, and(
      eq(organizationMembersSchema.organizationId, organizationsSchema.id),
      eq(organizationMembersSchema.clerkUserId, userId),
      eq(organizationMembersSchema.role, 'owner'),
    )).where(eq(organizationsSchema.clerkOrgId, orgId)).limit(1);
  if (!owner) {
    throw new PublicationError('forbidden', 'Only the owner can manage booking requirements.');
  }
  return { organizationId: owner.id, userId, clerkOrgId: orgId };
}

function draft(input: unknown) {
  const parsed = publicationDocument.parse(input);
  if (Buffer.byteLength(JSON.stringify(parsed)) > 256 * 1024) {
    throw new PublicationError('invalid', 'The booking requirements exceed the supported size.');
  }
  return parsed;
}

async function action<T>(work: (owner: Awaited<ReturnType<typeof authorizedOwner>>) => Promise<T>) {
  try {
    return { ok: true as const, data: await work(await authorizedOwner()) };
  } catch (failure) {
    if (failure instanceof PublicationError) {
      return { ok: false as const, code: failure.code, message: failure.message };
    }
    if (failure instanceof z.ZodError) {
      return { ok: false as const, code: 'invalid' as const, message: 'Review the booking requirements and try again.' };
    }
    return { ok: false as const, code: 'unavailable' as const, message: 'Booking requirements are temporarily unavailable.' };
  }
}

export async function readBookingRequirements() {
  return action(owner => inspectPublication(owner.organizationId));
}

export async function readBookingRequirementsEditor() {
  return action(owner => inspectPublicationAuthoring(owner.organizationId));
}

export async function validateBookingRequirements(document: unknown, expectedRevision: unknown) {
  return action(owner => validatePublication(owner.organizationId, revisionSchema.parse(expectedRevision), draft(document)));
}

export async function publishBookingRequirements(document: unknown, expectedRevision: unknown) {
  return action(owner => writePublication({
    action: 'publish', organization_id: owner.organizationId,
    expected_revision: revisionSchema.parse(expectedRevision), document: draft(document),
  }, owner, publicationExecutor()));
}

export async function removeBookingRequirements(expectedRevision: unknown) {
  return action(owner => writePublication({
    action: 'remove', organization_id: owner.organizationId,
    expected_revision: revisionSchema.parse(expectedRevision),
  }, owner, publicationExecutor()));
}
