import { randomUUID } from 'node:crypto';

import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { connection, db } from '@/libs/DB';
import {
  availabilitySettingsSchema, bookingsSchema, catalogItemsSchema, faqAnswersSchema,
  knowledgeChunksSchema, organizationEntityPublicationsSchema, organizationsSchema,
  staffSchema, staffServicesSchema,
} from '@/models/Schema';
import { organizationServiceScope, serviceLabelConflict } from '@/services/serviceCategories';
import { buildDefaultAvailabilityConfig, getAvailabilitySettings } from '@/services/availabilitySettings';
import { embedFaqAnswer } from '@/services/faqIndex';

const id = z.number().int().positive().max(2147483647);
const name = z.string().trim().min(1).max(255);
const time = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
const service = z.object({
  name,
  price: z.number().min(0).max(100000),
  duration_minutes: z.number().int().min(1).max(720),
}).strict();
const workHours = { start: time, end: time };
const scope = { organization_id: id };
const commandSchema = z.discriminatedUnion('action', [
  z.object({
    ...scope, action: z.literal('initialize'),
    services: z.array(service).min(1).max(30),
    staff: z.array(z.object({
      name, ...workHours, services: z.array(name).min(1).max(30),
    }).strict()).min(1).max(30),
    business_hours: z.array(z.object({
      ...workHours, day: z.number().int().min(0).max(6),
    }).strict()).min(1).max(7),
    booking_window_hours: z.number().int().min(1).max(2160),
    faqs: z.array(z.object({
      question: z.string().trim().min(1).max(500),
      answer: z.string().trim().min(1).max(2000),
    }).strict()).min(1).max(20),
  }).strict(),
  z.object({ ...scope, action: z.literal('replace_service'), service_id: id, replacement: service }).strict(),
  z.object({ ...scope, action: z.literal('set_eligibility'), staff_id: id, service_ids: z.array(id).max(30) }).strict(),
]);
type Command = z.infer<typeof commandSchema>;
type Initial = Extract<Command, { action: 'initialize' }>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function catalogueRow(organizationId: number, entry: z.infer<typeof service>) {
  return {
    organizationId, name: entry.name, type: 'service' as const,
    config: { price: entry.price, durationMinutes: entry.duration_minutes, reservationFee: 0 },
  };
}

async function assertTemplateFree(reader: Pick<typeof db, 'select'>, organizationId: number) {
  const [row] = await reader.select({
    category: organizationsSchema.businessCategoryId,
    domain: organizationEntityPublicationsSchema.bookingDomain,
  }).from(organizationsSchema).leftJoin(
    organizationEntityPublicationsSchema,
    eq(organizationEntityPublicationsSchema.organizationId, organizationsSchema.id),
  ).where(eq(organizationsSchema.id, organizationId));
  if (row?.domain !== 'service' || row.category !== null) {
    throw new Error('An explicit template-free service assignment is required');
  }
}

async function lockTemplateFree(tx: Tx, organizationId: number) {
  await tx.select({ id: organizationsSchema.id }).from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId)).for('update');
  await assertTemplateFree(tx, organizationId);
}

async function prepareInitialization(request: Initial) {
  const conflict = serviceLabelConflict(request.services.map(row => ({ name: row.name, category: null })));
  if (conflict) throw new Error(conflict);
  const names = new Set(request.services.map(row => row.name.toLowerCase()));
  const covered = new Set(request.staff.flatMap(member => member.services.map(value => value.toLowerCase())));
  if (names.size !== request.services.length
    || names.size !== covered.size || [...covered].some(value => !names.has(value))
    || request.staff.some(member => member.start >= member.end || new Set(member.services.map(s => s.toLowerCase())).size !== member.services.length)
    || request.business_hours.some(day => day.start >= day.end)
    || new Set(request.business_hours.map(day => day.day)).size !== request.business_hours.length) {
    throw new Error('Invalid or incomplete service eligibility or opening hours');
  }

  const chunks = await Promise.all(request.faqs.map(entry => embedFaqAnswer(entry.question, entry.answer)));
  if (chunks.some(({ embedding }) => embedding.length !== 512 || embedding.some(value => !Number.isFinite(value))
    || !embedding.some(value => value !== 0))) {
    throw new Error('FAQ indexing requires a valid 512-dimensional embedding');
  }
  return chunks;
}

async function assertPristine(reader: Pick<typeof db, 'select'>, organizationId: number) {
  const [existing] = await reader.select({ id: catalogItemsSchema.id }).from(catalogItemsSchema)
    .where(eq(catalogItemsSchema.organizationId, organizationId)).limit(1);
  const [existingStaff] = await reader.select({ id: staffSchema.id }).from(staffSchema)
    .where(eq(staffSchema.organizationId, organizationId)).limit(1);
  const [existingFaq] = await reader.select({ id: faqAnswersSchema.id }).from(faqAnswersSchema)
    .where(eq(faqAnswersSchema.organizationId, organizationId)).limit(1);
  if (existing || existingStaff || existingFaq || await getAvailabilitySettings(organizationId, reader)) {
    throw new Error('Onboarding requires an empty catalogue, staff, FAQ and availability records');
  }
}

async function initialize(tx: Tx, request: Initial, chunks: Awaited<ReturnType<typeof prepareInitialization>>) {
  const organizationId = request.organization_id;
  await assertPristine(tx, organizationId);

  const services = await tx.insert(catalogItemsSchema).values(request.services.map(item => catalogueRow(organizationId, item)))
    .returning({ id: catalogItemsSchema.id, name: catalogItemsSchema.name });
  const serviceIds = new Map(services.map(row => [row.name.toLowerCase(), row.id]));
  const staffIds: number[] = [];
  for (const member of request.staff) {
    const [staff] = await tx.insert(staffSchema).values({
      organizationId, name: member.name, role: '', workStartTime: member.start, workEndTime: member.end,
    }).returning({ id: staffSchema.id });
    staffIds.push(staff!.id);
    await tx.insert(staffServicesSchema).values(member.services.map(value => ({
      staffId: staff!.id, serviceId: serviceIds.get(value.toLowerCase())!,
    })));
  }

  const config = buildDefaultAvailabilityConfig();
  config.business_hours = request.business_hours.map(day => ({
    dayOfWeek: day.day, isOpen: true, startTime: day.start, endTime: day.end,
  }));
  config.booking_rules = { earliestBookingHours: 0, latestBookingHours: request.booking_window_hours };
  await tx.insert(availabilitySettingsSchema).values({ id: randomUUID(), organizationId, config });

  for (const [index, faq] of request.faqs.entries()) {
    const [answer] = await tx.insert(faqAnswersSchema).values({ organizationId, ...faq })
      .returning({ id: faqAnswersSchema.id });
    await tx.insert(knowledgeChunksSchema).values({
      orgId: organizationId, sourceType: 'qa', sourceId: answer!.id, ...chunks[index]!,
    });
  }
  return { services, staff_ids: staffIds, indexed_faqs: chunks.length };
}

async function replaceService(tx: Tx, request: Extract<Command, { action: 'replace_service' }>) {
  const organizationId = request.organization_id;
  const scope = and(
    eq(catalogItemsSchema.id, request.service_id), eq(catalogItemsSchema.organizationId, organizationId),
    eq(catalogItemsSchema.type, 'service'), eq(catalogItemsSchema.isActive, true),
  );
  const [current] = await tx.select({ id: catalogItemsSchema.id }).from(catalogItemsSchema).where(scope).for('update');
  if (!current) throw new Error('Expected an active service belonging to this organization');
  await lockTemplateFree(tx, organizationId);

  const [booking] = await tx.select({ id: bookingsSchema.id }).from(bookingsSchema).where(
    and(eq(bookingsSchema.organizationId, organizationId), eq(bookingsSchema.catalogItemId, current.id)),
  ).limit(1);
  if (booking) throw new Error('An appointment still references this service');
  const others = await tx.select().from(catalogItemsSchema).where(and(
    organizationServiceScope(organizationId), eq(catalogItemsSchema.isActive, true),
    sql`${catalogItemsSchema.id} <> ${current.id}`,
  ));
  const conflict = serviceLabelConflict([
    ...others.map(row => ({ name: row.name, category: row.config.category })),
    { name: request.replacement.name, category: null },
  ]);
  if (conflict) throw new Error(conflict);
  await tx.update(catalogItemsSchema).set({ isActive: false, updatedAt: new Date() }).where(scope);
  const [replacement] = await tx.insert(catalogItemsSchema).values(catalogueRow(organizationId, request.replacement))
    .returning({ id: catalogItemsSchema.id });
  return { retired_service_id: current.id, service_id: replacement!.id };
}

async function setEligibility(tx: Tx, request: Extract<Command, { action: 'set_eligibility' }>) {
  if (request.service_ids.length) {
    const services = await tx.select({ id: catalogItemsSchema.id }).from(catalogItemsSchema).where(and(
      inArray(catalogItemsSchema.id, request.service_ids),
      eq(catalogItemsSchema.organizationId, request.organization_id),
      eq(catalogItemsSchema.type, 'service'), eq(catalogItemsSchema.isActive, true),
    )).orderBy(catalogItemsSchema.id).for('share');
    if (services.length !== request.service_ids.length) {
      throw new Error('Eligibility requires distinct active services belonging to this organization');
    }
  }

  const [staff] = await tx.select({ id: staffSchema.id }).from(staffSchema).where(and(
    eq(staffSchema.id, request.staff_id), eq(staffSchema.organizationId, request.organization_id),
  )).for('update');
  if (!staff) throw new Error('Staff does not belong to this organization');

  await lockTemplateFree(tx, request.organization_id);
  await tx.delete(staffServicesSchema).where(eq(staffServicesSchema.staffId, staff.id));
  if (request.service_ids.length) {
    await tx.insert(staffServicesSchema).values(request.service_ids.map(serviceId => ({ staffId: staff.id, serviceId })));
  }
  return { staff_id: staff.id, service_ids: request.service_ids };
}

async function main() {
  if (!process.env.DB_HOST || !process.env.DB_PORT || !process.env.DB_NAME || !process.env.DB_USER) {
    throw new Error('Explicit Commerce operator database connection settings are required');
  }
  const { rows: [authority] } = await db.execute(sql`
    SELECT has_table_privilege(current_user, 'public.organization_entity_publications', 'INSERT')
       AND has_table_privilege(current_user, 'public.organization_entity_publications', 'UPDATE') AS allowed
  `);
  if (authority?.allowed !== true) throw new Error('Platform configuration operator privileges are required');

  const pieces: Buffer[] = [];
  let size = 0;
  for await (const piece of process.stdin) {
    size += piece.length;
    if (size > 128 * 1024) throw new Error('Onboarding command exceeds the input limit');
    pieces.push(piece);
  }
  const request = commandSchema.parse(JSON.parse(Buffer.concat(pieces).toString('utf8')));
  const organizationId = request.organization_id;
  await assertTemplateFree(db, organizationId);
  if (request.action === 'initialize') {
    const { rows: [grants] } = await db.execute(sql`
      SELECT bool_and(has_table_privilege(current_user, name, permission)) AS allowed
      FROM (VALUES ('public.organizations', 'UPDATE'), ('public.catalog_items', 'INSERT'),
        ('public.staff', 'INSERT'), ('public.staff_services', 'INSERT'),
        ('public.availability_settings', 'INSERT'), ('public.faq_answers', 'INSERT'),
        ('public.knowledge_chunks', 'INSERT')) AS grants(name, permission)
    `);
    if (grants?.allowed !== true) throw new Error('Commerce onboarding table grants are required');
    await assertPristine(db, organizationId);
  }
  const chunks = request.action === 'initialize' ? await prepareInitialization(request) : [];
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    // Phase 7 takes its catalogue locks before the organization lock.
    await tx.execute(sql`LOCK TABLE public.catalog_items, public.staff, public.staff_services IN ROW EXCLUSIVE MODE`);
    if (request.action === 'replace_service') return replaceService(tx, request);
    if (request.action === 'initialize') {
      await lockTemplateFree(tx, organizationId);
      return initialize(tx, request, chunks);
    }
    return setEligibility(tx, request);
  });
}

main().then(result => console.log(JSON.stringify(result))).catch((error: unknown) => {
  console.error(error instanceof Error && !('query' in error) ? error.message : 'Commerce rejected the database operation');
  process.exitCode = 1;
}).finally(() => connection.end());
