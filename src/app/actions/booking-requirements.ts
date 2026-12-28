'use server';

import { Buffer } from 'node:buffer';

import { auth } from '@clerk/nextjs/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import {
  confirmSchedulingReceipt,
  expectedSchemaVersion,
  inspectPublication,
  inspectPublicationAuthoring,
  publicationDocument,
  PublicationError,
  serviceOperations,
  validatePublication,
  writePublication,
} from '@/services/organizationEntityPublication';
import { refreshServiceIndex } from '@/services/serviceCatalogueIndex';
import { prepareSchedulingEdit, schedulingEditSchema } from '@/services/serviceSchedulingPublication';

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

export async function saveServiceScheduling(input: unknown, expectedRevision: unknown) {
  return action(async (owner) => {
    const edit = schedulingEditSchema.parse(input);
    const revision = revisionSchema.parse(expectedRevision);
    if (edit.organizationId !== owner.organizationId) {
      throw new PublicationError('forbidden', 'The active organization changed. Select the original organization before retrying.');
    }
    const first = await prepareSchedulingEdit(edit);
    if (first.acknowledged) {
      return confirmSchedulingReceipt(owner.organizationId, owner, first.acknowledged);
    }

    const current = await inspectPublication(owner.organizationId);
    if (current.revision !== revision) {
      throw new PublicationError('stale', 'The requirements changed. Reload before publishing the scheduling change.');
    }
    const { revision: _storedRevision, ...existing } = current.entity_configuration ?? {
      schema_version: 1,
      entities: {},
      service_overrides: {},
    };
    const document = draft(existing);
    const version = document.schema_version === 1 ? undefined : document.schema_version;
    const { prepared } = first;
    try {
      await writePublication({
        action: 'publish',
        organization_id: owner.organizationId,
        expected_revision: revision,
        expected_schema_version: version,
        document,
        service_operations: [{ service_id: prepared.row.id, completion_operation: edit.operation }],
      }, owner, prepared);
    } catch (failure) {
      if (!(failure instanceof PublicationError) || !['stale', 'changed'].includes(failure.code)) {
        throw failure;
      }
      const result = await prepareSchedulingEdit(edit);
      if (result.acknowledged) {
        return confirmSchedulingReceipt(owner.organizationId, owner, result.acknowledged);
      }
      throw failure;
    }
    refreshServiceIndex(owner.organizationId);
    return { serviceId: prepared.row.id };
  });
}

export async function removeBookingRequirements(expectedRevision: unknown, expectedVersion?: unknown) {
  return action(owner => writePublication({
    action: 'remove',
    organization_id: owner.organizationId,
    expected_schema_version: expectedSchemaVersion.parse(expectedVersion),
    expected_revision: revisionSchema.parse(expectedRevision),
  }, owner));
}
