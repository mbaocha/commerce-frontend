import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { isTemplateFreeServiceCategory } from '@/config/globalConfig';
import { connection, db } from '@/libs/DB';
import { organizationEntityPublicationsSchema as publications, organizationsSchema } from '@/models/Schema';
import { getOrganizationServices } from '@/services/organizationServices';
import { getOrganizationStaff } from '@/services/organizationStaff';

const requestScope = { organization_id: z.number().int().positive().max(2147483647) };
const writeScope = { ...requestScope, expected_revision: z.string().uuid().nullable() };
const jsonMap = z.custom<Record<string, unknown>>(
  value => value !== null && typeof value === 'object' && !Array.isArray(value),
);
const publicationDocument = z.object({
  schema_version: z.literal(1),
  entities: jsonMap,
  service_overrides: jsonMap,
}).strict();
const commandSchema = z.discriminatedUnion('action', [
  z.object({ ...requestScope, action: z.literal('inspect') }).strict(),
  z.object({
    ...writeScope,
    action: z.literal('publish'),
    document: publicationDocument,
  }).strict(),
  z.object({
    ...writeScope,
    action: z.literal('activate'),
    expected_revision: writeScope.expected_revision.default(null),
    document: publicationDocument.optional(),
  }).strict(),
  z.object({ ...writeScope, action: z.literal('remove') }).strict(),
  z.object({
    ...writeScope,
    action: z.literal('set_assignment'),
    booking_domain: z.literal('service').nullable(),
    business_category_id: z.string().min(1).max(100).nullable(),
  }).strict(),
]);

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const absolutePath = z.string().refine(isAbsolute);
const manifestSchema = z.object({
  release_root: absolutePath,
  python: absolutePath,
  serving_artifacts: z.array(fingerprint).min(1),
}).strict();
const validationSchema = z.object({
  valid: z.literal(true),
  schema_version: z.literal(1),
  artifact: fingerprint,
  retired_override_service_ids: z.array(z.array(z.number().int().positive())).length(1),
}).strict();

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function readState(tx: Tx, organizationId: number) {
  const [state] = await tx.select({
    booking_domain: publications.bookingDomain,
    business_category_id: organizationsSchema.businessCategoryId,
    revision: publications.revision,
    entity_configuration: publications.entityConfiguration,
  }).from(organizationsSchema).leftJoin(
    publications, eq(publications.organizationId, organizationsSchema.id),
  ).where(eq(organizationsSchema.id, organizationId));
  if (!state) {
    throw new Error('Organization does not exist');
  }
  return state;
}

async function readCatalogue(tx: Tx, organizationId: number, category: string | null) {
  const { services, retired_service_ids } = await getOrganizationServices(
    organizationId, { includeRetired: true, templateCategory: category }, tx,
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

function validate(snapshot: object) {
  const manifestPath = absolutePath.parse(process.env.DIALOGCART_SERVING_VALIDATOR_MANIFEST);
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  if (new Set(manifest.serving_artifacts).size !== 1) {
    throw new Error('Serving Core releases require a compatible validator artifact');
  }
  const result = spawnSync(manifest.python, ['-B', '-m', 'core.config.validate_entity_publication'], {
    cwd: join(manifest.release_root, 'src'),
    env: { NODE_ENV: 'production', PYTHONNOUSERSITE: '1' },
    input: JSON.stringify([snapshot]),
    timeout: 15000,
    maxBuffer: 64 * 1024,
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) {
    throw new Error('Core rejected the configuration or the release validator failed');
  }
  const evidence = validationSchema.parse(JSON.parse(result.stdout));
  if (evidence.artifact !== manifest.serving_artifacts[0]) {
    throw new Error('Validator artifact differs from the serving Core release');
  }
  return evidence.retired_override_service_ids[0];
}

async function main() {
  if (!process.env.DB_HOST || !process.env.DB_PORT || !process.env.DB_NAME || !process.env.DB_USER) {
    throw new Error('Explicit Commerce operator database connection settings are required');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 256 * 1024) {
      throw new Error('Configuration command exceeds the input limit');
    }
    chunks.push(chunk);
  }
  const request = commandSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const organizationId = request.organization_id;
  if (request.action === 'inspect') {
    const state = await db.transaction(tx => readState(tx, organizationId), { accessMode: 'read only' });
    return { organization_id: organizationId, ...state };
  }

  const original = await db.transaction(async (tx) => {
    const state = await readState(tx, organizationId);
    if (state.revision !== request.expected_revision) {
      throw new Error('Stale expected revision');
    }
    const needsValidation = request.action === 'publish' || request.action === 'activate'
      || (request.action === 'set_assignment' && request.booking_domain === 'service');
    const category = request.action === 'set_assignment' ? request.business_category_id : state.business_category_id;
    return { state, category, catalogue: needsValidation ? await readCatalogue(tx, organizationId, category) : null };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

  const bookingDomain = request.action === 'activate' ? 'service'
    : request.action === 'set_assignment' ? request.booking_domain : original.state.booking_domain;
  const { category } = original;
  const revision = randomUUID();
  const body = request.action === 'publish' ? request.document
    : request.action === 'activate' ? request.document ?? original.state.entity_configuration
      : request.action === 'set_assignment' ? original.state.entity_configuration
      : null;
  if (body && !bookingDomain) {
    throw new Error('A published configuration requires an explicit service assignment');
  }
  const document = body ? { ...body, revision } : null;
  const retired = original.catalogue ? validate({
    ...original.catalogue,
    booking_domain: bookingDomain,
    business_category_id: isTemplateFreeServiceCategory(category) ? null : category,
    entity_configuration: document,
  }) : [];

  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    if (original.catalogue) {
      // Protect the complete evidence from inserts and lifecycle changes during commit.
      await tx.execute(sql`LOCK TABLE public.catalog_items, public.staff, public.staff_services IN SHARE MODE`);
    }
    await tx.select({ id: organizationsSchema.id }).from(organizationsSchema)
      .where(eq(organizationsSchema.id, organizationId)).for('update');
    const state = await readState(tx, organizationId);
    if (!isDeepStrictEqual(state, original.state)
      || (original.catalogue && !isDeepStrictEqual(await readCatalogue(tx, organizationId, category), original.catalogue))) {
      throw new Error('Authoritative publication inputs changed');
    }
    if (request.action === 'set_assignment' && category !== state.business_category_id) {
      await tx.update(organizationsSchema).set({ businessCategoryId: category, updatedAt: new Date() })
        .where(eq(organizationsSchema.id, organizationId));
    }
    const values = { bookingDomain, revision, entityConfiguration: document };
    await tx.insert(publications).values({ organizationId, ...values })
      .onConflictDoUpdate({ target: publications.organizationId, set: values });
  });
  return { organization_id: organizationId, revision, retired_override_service_ids: retired };
}

main().then(result => console.log(JSON.stringify(result))).catch((failure: unknown) => {
  const reason = failure instanceof Error && !('query' in failure)
    ? failure.message : 'Commerce rejected the database operation';
  console.error(reason);
  process.exitCode = 1;
}).finally(() => connection.end());
