import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { connection, db } from '@/libs/DB';
import { catalogItemsSchema, organizationEntityPublicationsSchema as publications, organizationsSchema } from '@/models/Schema';
import { attachmentPolicy, attachmentsEnabled } from '@/services/attachmentGate';
import { getOrganizationServices, projectOrganizationService } from '@/services/organizationServices';
import { getOrganizationStaff } from '@/services/organizationStaff';
import { invalidateServiceChunks, organizationServiceScope } from '@/services/serviceCategories';
import { reconcileOptionImages } from '@/services/serviceImages';
import { type PreparedSchedulingEdit, readSchedulingInputs, type SchedulingReceipt } from '@/services/serviceSchedulingPublication';

const requestScope = { organization_id: z.number().int().positive().max(2147483647) };
export const expectedSchemaVersion = z.union([z.literal(2), z.literal(3), z.literal(4)]).optional();
const writeScope = {
  ...requestScope,
  expected_revision: z.string().uuid().nullable(),
  expected_schema_version: expectedSchemaVersion,
};
const jsonMap = z.custom<Record<string, unknown>>(
  value => value !== null && typeof value === 'object' && !Array.isArray(value),
);
export const publicationDocument = z.object({
  schema_version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  entities: jsonMap,
  service_overrides: jsonMap,
  // ADR-012 D03: the retired service_assistance key is rejected by .strict().
}).strict();
export const serviceOperations = z.array(z.object({
  service_id: z.number().int().positive().max(2147483647),
  completion_operation: z.enum(['appointment', 'information']),
}).strict()).refine(changes => Buffer.byteLength(JSON.stringify(changes)) <= 256 * 1024).optional();

export const commandSchema = z.discriminatedUnion('action', [
  z.object({ ...requestScope, action: z.literal('inspect') }).strict(),
  z.object({
    ...writeScope,
    action: z.literal('publish'),
    document: publicationDocument,
    service_operations: serviceOperations,
  }).strict(),
  z.object({ ...writeScope, action: z.literal('remove') }).strict(),
]);

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const absolutePath = z.string().refine(isAbsolute);
const manifestSchema = z.object({
  release_root: absolutePath,
  python: absolutePath,
  serving_artifacts: z.array(fingerprint).min(1),
}).strict();
const conditionSchema = z.record(z.array(z.string()));
export const authoringSchema = z.object({
  definitions: z.array(z.object({
    name: z.string(),
    type: z.enum(['text', 'enum', 'catalog', 'boolean', 'integer', 'decimal', 'money', 'calendar_date', 'document']),
    formats: z.array(z.string()).optional(),
    retention_class: z.string().optional(),
    category: z.string().optional(),
    acknowledge: z.boolean().optional(),
    channel_restricted: z.boolean().optional(),
    unit: z.string().optional(),
    currency: z.string().optional(),
    origin: z.enum(['platform', 'vertical', 'business']),
    enabled: z.boolean().optional(),
    applicable: z.boolean().optional(),
    required: z.boolean().optional(),
    display_label: z.string().optional(),
    description: z.string().optional(),
    values: z.array(z.object({ value: z.string(), description: z.string().optional() })).optional(),
    applicable_when: conditionSchema.nullish(),
    required_when: conditionSchema.nullish(),
  })),
  limits: z.object({
    custom_fields: z.number().int(),
    enum_values: z.number().int(),
    enum_value_bytes: z.number().int(),
    description_bytes: z.number().int(),
  }),
});
const validationSchema = z.object({
  valid: z.literal(true),
  schema_version: z.literal(1),
  artifact: fingerprint,
  retired_override_service_ids: z.array(z.array(z.number().int().positive())).length(1),
  authoring: authoringSchema.optional(),
}).strict();

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function readState(tx: Tx, organizationId: number) {
  const [state] = await tx.select({
    business_category_id: organizationsSchema.businessCategoryId,
    revision: publications.revision,
    entity_configuration: publications.entityConfiguration,
  }).from(organizationsSchema).leftJoin(
    publications,
    eq(publications.organizationId, organizationsSchema.id),
  ).where(eq(organizationsSchema.id, organizationId));
  if (!state) {
    throw new Error('Organization does not exist');
  }
  return state;
}

async function readCatalogue(tx: Tx, organizationId: number) {
  const { services, retired_service_ids } = await getOrganizationServices(
    organizationId,
    { includeRetired: true },
    tx,
  );
  if (!retired_service_ids) {
    throw new Error('Authoritative retirement evidence is missing');
  }
  const staff = await getOrganizationStaff(organizationId, { isAvailable: true }, tx);
  for (const person of staff) {
    person.services.sort((a, b) => a.id - b.id);
  }
  return {
    services: services.sort((a, b) => a.id - b.id),
    retired_service_ids,
    staff: staff.sort((a, b) => a.id - b.id),
  };
}

export class PublicationError extends Error {
  constructor(readonly code: 'forbidden' | 'stale' | 'changed' | 'invalid' | 'validator', message: string) {
    super(message);
  }
}

type PublicationDocument = z.infer<typeof publicationDocument>;
type Command = z.infer<typeof commandSchema>;
type Owner = { userId: string; clerkOrgId: string };

function validatorFailure() {
  return new PublicationError('validator', 'Publication validator is currently unavailable');
}

async function servingManifest() {
  try {
    const manifestPath = absolutePath.parse(process.env.DIALOGCART_SERVING_VALIDATOR_MANIFEST);
    const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
    if (new Set(manifest.serving_artifacts).size !== 1) {
      throw validatorFailure();
    }
    return manifest;
  } catch {
    throw validatorFailure();
  }
}

async function validate(snapshot: object, authoring = false) {
  try {
    const manifest = await servingManifest();
    const result = await new Promise<{ stdout: string; exitCode: number | string | null }>((resolve, reject) => {
      const child = execFile(
        manifest.python,
        ['-B', '-m', 'core.config.validate_entity_publication', ...(authoring ? ['--authoring-view'] : [])],
        {
          cwd: join(manifest.release_root, 'src'),
          env: { NODE_ENV: 'production', PYTHONNOUSERSITE: '1' },
          timeout: 15000,
          maxBuffer: authoring ? 2 * 1024 * 1024 : 64 * 1024,
          encoding: 'utf8',
        },
        (error, stdout) => {
          if (error && error.code !== 1) {
            reject(validatorFailure());
          } else {
            resolve({ stdout, exitCode: error?.code ?? null });
          }
        },
      );
      child.stdin?.on('error', () => reject(validatorFailure()));
      child.stdin?.end(JSON.stringify([snapshot]));
    });
    const raw: unknown = JSON.parse(result.stdout);
    if (result.exitCode === 1) {
      const invalid = z.object({ valid: z.literal(false), reason: z.string() }).parse(raw);
      const messages: Record<string, string> = {
        'Invalid or duplicate enum entry': 'Use unique answer choices within the supported text limits.',
        'Missing enum values': 'Add answer choices within the supported limits.',
        'Unknown or disabled enum controller': 'Choose an available multiple-choice requirement for the condition.',
        'Cyclic entity conditions': 'Remove the circular dependency between requirements.',
        'Too many enabled custom entity fields': 'Disable or remove some custom booking requirements.',
        'Too many potentially applicable booking subject fields': 'Reduce the number of booking details for that service.',
        'Unverified service identity': 'Reload the service list and retry with an active or retained service.',
        'Mandatory document requires a scheduled service': 'A document can be required only for scheduled services. Make it optional or not applicable for non-scheduled services.',
      };
      throw new PublicationError('invalid', messages[invalid.reason] ?? 'Review the booking requirements and try again.');
    }
    const evidence = validationSchema.parse(raw);
    if (evidence.artifact !== manifest.serving_artifacts[0]) {
      throw validatorFailure();
    }
    return { retired: evidence.retired_override_service_ids[0], manifest, authoring: evidence.authoring };
  } catch (failure) {
    if (failure instanceof PublicationError) {
      throw failure;
    }
    throw validatorFailure();
  }
}

export async function inspectPublication(organizationId: number) {
  const state = await db.transaction(tx => readState(tx, organizationId), { accessMode: 'read only' });
  return { organization_id: organizationId, ...state };
}

function requireCompatibleWriter(document: Record<string, unknown> | null, expected?: 2 | 3 | 4) {
  const version = document?.schema_version;
  if ((version === 2 || version === 3 || version === 4 ? version : undefined) !== expected) {
    throw new PublicationError('invalid', 'Use a compatible publisher for these service requirements.');
  }
}

// ADR-012 5C.4: a document field needs files to be on for this business, a retention class with a maximum
// and, when it names one, a category the platform knows. Core treats both names as opaque.
async function requireDocumentPolicy(organizationId: number, document: PublicationDocument) {
  const fields = Object.values(document.entities)
    .map(field => field as { type?: unknown; retention_class?: unknown; category?: unknown } | null)
    .filter(field => field?.type === 'document');
  if (!fields.length) {
    return;
  }
  if (!await attachmentsEnabled(connection, organizationId)) {
    throw new PublicationError('invalid', 'Document requirements need customer file uploads to be enabled for this business.');
  }
  const policy = attachmentPolicy();
  for (const field of fields) {
    if (typeof field!.retention_class !== 'string' || !Object.hasOwn(policy?.classes ?? {}, field!.retention_class)) {
      throw new PublicationError('invalid', 'Choose an available retention period for each document.');
    }
    if (field!.category !== undefined && !policy?.categories?.includes(field!.category as string)) {
      throw new PublicationError('invalid', 'Choose an available document category.');
    }
  }
}

export async function inspectPublicationAuthoring(organizationId: number) {
  const [state, catalogue] = await Promise.all([
    inspectPublication(organizationId),
    getOrganizationServices(organizationId),
  ]);
  const services = catalogue.services.map(({ id, name, category, completion_operation }) => ({
    id,
    name,
    category,
    ...(completion_operation !== undefined ? { completion_operation } : {}),
  }));
  const { authoring } = await validate(state, true);
  if (!authoring) {
    throw validatorFailure();
  }
  const policy = attachmentPolicy();
  // Offered only when a document requirement could be published for this business.
  const documents = await attachmentsEnabled(connection, organizationId)
    ? { document_classes: policy?.classes ?? {}, document_categories: policy?.categories ?? [] }
    : { document_classes: {}, document_categories: [] };
  return { ...state, ...authoring, services, ...documents };
}

export async function validatePublication(
  organizationId: number,
  expectedRevision: string | null,
  input: PublicationDocument,
  expected?: 2 | 3 | 4,
) {
  await requireDocumentPolicy(organizationId, input);
  const document = { ...input, revision: randomUUID() };
  const original = await publicationSnapshot(organizationId, expectedRevision, true);
  requireCompatibleWriter(original.state.entity_configuration, expected);
  const { retired } = await validate({
    ...original.catalogue,
    business_category_id: original.state.business_category_id,
    entity_configuration: document,
  });
  return { retired_override_service_ids: retired };
}

async function publicationSnapshot(organizationId: number, expectedRevision: string | null, withCatalogue: boolean) {
  return db.transaction(async (tx) => {
    const state = await readState(tx, organizationId);
    if (state.revision !== expectedRevision) {
      throw new PublicationError('stale', 'Stale expected revision');
    }
    const catalogue = withCatalogue ? await readCatalogue(tx, organizationId) : null;
    return { state, catalogue };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

// Derive protected names from Core, never from the client draft. Existing legacy
// overrides must survive unchanged, including overrides for retired services.
function protectedSettings(document: Record<string, unknown> | null, names: Set<string>) {
  const select = (fields: unknown) => Object.fromEntries(
    Object.entries(jsonMap.parse(fields)).filter(([name]) => names.has(name)),
  );
  const overrides = Object.entries(jsonMap.parse(document?.service_overrides ?? {}))
    .map(([id, fields]) => [id, select(fields)] as const)
    .filter(([, fields]) => Object.keys(fields).length);
  return { entities: select(document?.entities ?? {}), overrides: Object.fromEntries(overrides) };
}

async function lockOwnerPublication(tx: Tx, organizationId: number, owner: Owner, lockCatalogue: boolean) {
  const lock = await tx.execute(sql`SELECT public.lock_owner_entity_publication(
    ${organizationId}, ${owner.userId}, ${owner.clerkOrgId}, ${lockCatalogue}
  ) AS authorized`);
  if (lock.rows[0]?.authorized !== true) {
    throw new PublicationError('forbidden', 'Only the owner can manage booking requirements');
  }
}

export async function confirmSchedulingReceipt(organizationId: number, owner: Owner, receipt: SchedulingReceipt) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await lockOwnerPublication(tx, organizationId, owner, true);
    const current = (await readSchedulingInputs(tx, organizationId)).rows.find(row => row.id === receipt.id);
    if (!isDeepStrictEqual(current, receipt)) {
      throw new PublicationError('changed', 'The service changed. Reload the service list before trying again.');
    }
    return { serviceId: receipt.id };
  });
}

export async function writePublication(
  request: Exclude<Command, { action: 'inspect' }>,
  owner?: Owner,
  serviceEdit?: PreparedSchedulingEdit,
) {
  const organizationId = request.organization_id;
  const original = await publicationSnapshot(organizationId, request.expected_revision, request.action === 'publish');
  requireCompatibleWriter(original.state.entity_configuration, request.expected_schema_version);
  if (request.action === 'publish') {
    await requireDocumentPolicy(organizationId, request.document);
  }
  const revision = randomUUID();
  const document = request.action === 'publish' ? { ...request.document, revision } : null;
  const inherited = owner ? await validate(original.state, true) : null;
  if (inherited) {
    if (!inherited.authoring) {
      throw validatorFailure();
    }
    const protectedNames = new Set(inherited.authoring.definitions
      .filter(field => field.origin !== 'business').map(field => field.name));
    if (!isDeepStrictEqual(protectedSettings(original.state.entity_configuration, protectedNames), protectedSettings(document, protectedNames))) {
      throw new PublicationError('invalid', 'Standard booking fields cannot be changed.');
    }
  }
  const changes = request.action === 'publish' ? request.service_operations ?? [] : [];
  if (serviceEdit && (!owner || changes.length !== 1 || changes[0]?.service_id !== serviceEdit.row.id)) {
    throw new PublicationError('invalid', 'The scheduling change does not match the service being published.');
  }
  const operations = new Map(changes.map(change => [change.service_id, change.completion_operation]));
  const proposed = serviceEdit && original.catalogue
    ? [
        ...original.catalogue.services.filter(service => service.id !== serviceEdit.row.id),
        projectOrganizationService(serviceEdit.row),
      ].sort((a, b) => a.id - b.id)
    : original.catalogue?.services;
  const services = proposed?.map((service) => {
    const mode = operations.get(service.id);
    return mode ? { ...service, completion_operation: mode } : service;
  });
  if (changes.length !== operations.size || changes.some(change =>
    !services?.some(service => service.id === change.service_id))) {
    throw new PublicationError('invalid', 'Select distinct active services from this catalogue.');
  }
  const validated = original.catalogue
    ? await validate({
      ...original.catalogue,
      services,
      business_category_id: original.state.business_category_id,
      entity_configuration: document,
    })
    : null;

  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    if (changes.length) {
      // Acquire write intent before the tenant lock. Avoid upgrading a shared table lock.
      await tx.execute(owner
        ? sql`LOCK TABLE public.catalog_items IN ROW EXCLUSIVE MODE`
        : sql`LOCK TABLE public.catalog_items IN SHARE ROW EXCLUSIVE MODE`);
    }
    if (owner) {
      await lockOwnerPublication(tx, organizationId, owner, document !== null);
    } else {
      if (original.catalogue) {
        await tx.execute(sql`LOCK TABLE public.catalog_items, public.staff, public.staff_services IN SHARE MODE`);
      }
      await tx.select({ id: organizationsSchema.id }).from(organizationsSchema)
        .where(eq(organizationsSchema.id, organizationId)).for('update');
    }

    const state = await readState(tx, organizationId);
    if (state.revision !== request.expected_revision) {
      throw new PublicationError('stale', 'Stale expected revision');
    }
    if (!isDeepStrictEqual(state, original.state)
      || (original.catalogue && !isDeepStrictEqual(await readCatalogue(tx, organizationId), original.catalogue))) {
      throw new PublicationError('changed', 'Authoritative publication inputs changed');
    }

    if ((inherited && !isDeepStrictEqual(inherited.manifest, await servingManifest()))
      || (validated && !isDeepStrictEqual(validated.manifest, await servingManifest()))) {
      throw validatorFailure();
    }
    if (request.expected_schema_version !== undefined) {
      await tx.execute(sql`SELECT set_config('dialogcart.publication_revision', ${state.revision}, true)`);
    }
    if (serviceEdit) {
      if (!isDeepStrictEqual(await readSchedulingInputs(tx, organizationId), serviceEdit.inputs)) {
        throw new PublicationError('changed', 'The service catalogue changed. Reload the service list and retry.');
      }
      const { id, ...row } = serviceEdit.row;
      if (serviceEdit.insert) {
        await tx.insert(catalogItemsSchema).values({ ...row, id, organizationId, type: 'service' });
      } else {
        await tx.update(catalogItemsSchema).set({ name: row.name, config: row.config }).where(and(
          eq(catalogItemsSchema.id, id),
          organizationServiceScope(organizationId),
        ));
        await invalidateServiceChunks(tx, organizationId, [id]);
      }
    }
    for (const change of changes) {
      const updated = await tx.update(catalogItemsSchema).set({
        config: sql`jsonb_set(${catalogItemsSchema.config}, '{completionOperation}', to_jsonb(${change.completion_operation}::text))`,
        updatedAt: new Date(),
      }).where(and(
        eq(catalogItemsSchema.id, change.service_id),
        eq(catalogItemsSchema.organizationId, organizationId),
        eq(catalogItemsSchema.type, 'service'),
        eq(catalogItemsSchema.isActive, true),
        sql`jsonb_typeof(${catalogItemsSchema.config}) = 'object'`,
      )).returning({ id: catalogItemsSchema.id });
      if (updated.length !== 1) {
        throw new PublicationError('changed', 'Service configuration changed.');
      }
    }
    if (owner) {
      const committed = await tx.execute(sql`SELECT public.commit_owner_entity_publication(
        ${organizationId}, ${owner.userId}, ${owner.clerkOrgId}, ${request.expected_revision}::uuid,
        ${revision}::uuid, ${document === null ? null : JSON.stringify(document)}::jsonb
      ) AS status`);
      const status = committed.rows[0]?.status;
      if (status !== 'published') {
        throw new PublicationError(
          status === 'forbidden' ? 'forbidden' : status === 'stale' ? 'stale' : 'invalid',
          'Publication was rejected',
        );
      }
    } else {
      const values = { revision, entityConfiguration: document };
      await tx.insert(publications).values({ organizationId, ...values })
        .onConflictDoUpdate({ target: publications.organizationId, set: values });
    }
    await reconcileOptionImages(tx, organizationId, document, revision);
  });

  return { organization_id: organizationId, revision, retired_override_service_ids: validated?.retired ?? [] };
}
