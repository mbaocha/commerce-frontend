import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { catalogItemsSchema, organizationsSchema } from '@/models/Schema';
import { PublicationError } from '@/services/organizationEntityPublication';
import { catalogueServiceConfig } from '@/services/serviceCatalogueFields';
import { categoryLabels, organizationServiceScope, serviceLabelConflict } from '@/services/serviceCategories';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { categoryKey } from '@/utils/serviceCategory';

const identifier = z.number().int().positive().max(2147483647);
const fields = z.object({
  organizationId: identifier,
  name: z.string().trim().min(1).max(255),
  price: z.string().max(32),
  duration: z.string().max(32),
  details: z.string().max(16384),
  reservationFee: z.string().max(32),
  category: z.string().max(64).nullable().optional(),
});

export const schedulingEditSchema = z.discriminatedUnion('kind', [
  fields.extend({
    kind: z.literal('create'),
    creationKey: z.string().uuid(),
    operation: z.literal('information'),
  }).strict(),
  fields.extend({
    kind: z.literal('edit'),
    serviceId: identifier,
    updatedAt: z.string().datetime(),
    operation: z.enum(['appointment', 'information']),
  }).strict(),
]);
type SchedulingEdit = z.infer<typeof schedulingEditSchema>;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function readSchedulingInputs(tx: Transaction, organizationId: number) {
  const [organization] = await tx.select({
    businessCategoryId: organizationsSchema.businessCategoryId,
    serviceCategories: organizationsSchema.serviceCategories,
  }).from(organizationsSchema).where(eq(organizationsSchema.id, organizationId));
  if (!organization || getBusinessTypeForOrg(organization) !== 'services') {
    throw new PublicationError('invalid', 'This organization is not configured for services.');
  }
  const rows = await tx.select({
    id: catalogItemsSchema.id,
    name: catalogItemsSchema.name,
    config: catalogItemsSchema.config,
    isActive: catalogItemsSchema.isActive,
    canonicalKey: catalogItemsSchema.canonicalKey,
    updatedAt: catalogItemsSchema.updatedAt,
  }).from(catalogItemsSchema).where(organizationServiceScope(organizationId)).orderBy(catalogItemsSchema.id);
  if (rows.some(({ config }) => !config || typeof config !== 'object' || Array.isArray(config))) {
    throw new PublicationError('invalid', 'Review the service catalogue before changing scheduling.');
  }
  return { ...organization, rows };
}

type SchedulingInputs = Awaited<ReturnType<typeof readSchedulingInputs>>;
export type SchedulingReceipt = SchedulingInputs['rows'][number];

export type PreparedSchedulingEdit = {
  inputs: SchedulingInputs;
  row: {
    id: number;
    name: string;
    config: Record<string, unknown>;
    isActive: true;
    canonicalKey: string | null;
  };
  insert: boolean;
};

export async function prepareSchedulingEdit(edit: SchedulingEdit): Promise<
  { acknowledged: SchedulingReceipt; prepared?: never } | { acknowledged?: never; prepared: PreparedSchedulingEdit }
> {
  const inputs = await db.transaction(tx => readSchedulingInputs(tx, edit.organizationId), {
    accessMode: 'read only',
    isolationLevel: 'repeatable read',
  });
  const canonicalKey = edit.kind === 'create' ? `service-onboarding:${edit.creationKey}` : null;
  const current = edit.kind === 'create'
    ? inputs.rows.find(row => row.canonicalKey === canonicalKey)
    : inputs.rows.find(row => row.id === edit.serviceId);
  if ((edit.kind === 'edit' && !current) || current?.isActive === false) {
    throw new PublicationError('changed', 'The service has been retired or is no longer available.');
  }

  const category = edit.category === undefined
    ? current?.config.category
    : edit.category === null
      ? undefined
      : categoryLabels(inputs.serviceCategories, inputs.rows)
        .find(label => categoryKey(label) === categoryKey(edit.category!));
  if (typeof edit.category === 'string' && category === undefined) {
    throw new PublicationError('invalid', 'Please select an existing category or Uncategorized.');
  }

  const fields = catalogueServiceConfig({
    ...edit,
    category: typeof category === 'string' ? category : undefined,
  });
  if (current && edit.operation === 'information') {
    fields.durationMinutes = current.config.durationMinutes as number;
    fields.reservationFee = current.config.reservationFee as number;
  }
  const config = { ...current?.config, ...fields };
  const alreadySaved = current?.name === edit.name
    && current.config.completionOperation === edit.operation
    && Object.entries(fields).every(([key, value]) => Object.is(current.config[key], value));
  if (alreadySaved) {
    return { acknowledged: current };
  }
  if (current && (edit.kind === 'create' || current.updatedAt.toISOString() !== edit.updatedAt)) {
    throw new PublicationError('changed', 'The service changed. Reload the service list before trying again.');
  }

  const conflict = serviceLabelConflict([
    ...inputs.rows.filter(row => row.isActive && row.id !== current?.id)
      .map(row => ({ name: row.name, category: row.config.category })),
    { name: edit.name, category },
  ]);
  if (conflict) {
    throw new PublicationError('invalid', conflict);
  }

  const id = current?.id ?? (await db.execute<{ id: number }>(
    sql`SELECT nextval('public.catalog_items_id_seq')::integer AS id`,
  )).rows[0]!.id;
  return {
    prepared: {
      inputs,
      insert: !current,
      row: { id, name: edit.name, config, isActive: true, canonicalKey: current?.canonicalKey ?? canonicalKey },
    },
  };
}
