'use server';

import { Buffer } from 'node:buffer';

import { auth } from '@clerk/nextjs/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import {
  expectedSchemaVersion,
  inspectPublication,
  inspectPublicationAuthoring,
  publicationDocument,
  PublicationError,
  serviceOperations,
  validatePublication,
  writePublication,
} from '@/services/organizationEntityPublication';

const revisionSchema = z.string().uuid().nullable();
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

export async function validateBookingRequirements(document: unknown, expectedRevision: unknown, expectedVersion?: unknown) {
  return action(owner => validatePublication(owner.organizationId, revisionSchema.parse(expectedRevision), draft(document), expectedSchemaVersion.parse(expectedVersion)));
}

export async function publishBookingRequirements(document: unknown, expectedRevision: unknown, operations?: unknown, expectedVersion?: unknown) {
  return action(owner => writePublication({
    action: 'publish',
    organization_id: owner.organizationId,
    expected_schema_version: expectedSchemaVersion.parse(expectedVersion),
    expected_revision: revisionSchema.parse(expectedRevision),
    document: draft(document),
    service_operations: serviceOperations.parse(operations),
  }, owner));
}

export async function removeBookingRequirements(expectedRevision: unknown, expectedVersion?: unknown) {
  return action(owner => writePublication({
    action: 'remove',
    organization_id: owner.organizationId,
    expected_schema_version: expectedSchemaVersion.parse(expectedVersion),
    expected_revision: revisionSchema.parse(expectedRevision),
  }, owner));
}
