import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, organizationsSchema } from '@/models/Schema';
import { serviceAppointmentTerms } from '@/services/serviceBookingLifecycle';
import { supportsAppointments } from '@/services/serviceScheduling';
import { categoryLabel } from '@/utils/serviceCategory';

export type OrganizationServicesResult = {
  id: number;
  name: string;
  description: string | null;
  category: string | null;
  price: string;
  duration: number;
  is_active: boolean;
  completion_operation?: unknown;
  appointment_terms?: ReturnType<typeof serviceAppointmentTerms>;
};

export function projectOrganizationService(
  service: Pick<typeof catalogItemsSchema.$inferSelect, 'id' | 'name' | 'config' | 'isActive'>,
  country?: string | null,
  includeAppointmentTerms = false,
): OrganizationServicesResult {
  const config = (service.config ?? {}) as Record<string, unknown>;

  const terms = includeAppointmentTerms && country !== undefined && service.isActive && supportsAppointments(config)
    ? serviceAppointmentTerms(config, country)
    : undefined;
  return {
    ...(terms && { appointment_terms: terms }),
    id: service.id,
    name: service.name ?? '',
    description: (config.details as string) ?? null,
    category: categoryLabel(config.category),
    price: String(config.price ?? '0'),
    duration: Number(config.durationMinutes ?? 0),
    is_active: service.isActive ?? false,
    ...(typeof config !== 'object' || Array.isArray(config) || service.config === null
      ? { completion_operation: null }
      : Object.hasOwn(config, 'completionOperation') ? { completion_operation: config.completionOperation } : {}),
  };
}

export async function getOrganizationServices(
  organizationId: number,
  options?: {
    category?: string;
    isActive?: boolean;
    includeRetired?: boolean;
    includeAppointmentTerms?: boolean;
  },
  executor: Pick<typeof db, 'select'> = db,
) {
  const [organization] = await executor
    .select({ businessCategoryId: organizationsSchema.businessCategoryId, country: organizationsSchema.country })
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId))
    .limit(1);

  const conditions = [
    eq(catalogItemsSchema.organizationId, organizationId),
    eq(catalogItemsSchema.type, 'service'),
  ];

  if (!options?.includeRetired) {
    conditions.push(eq(catalogItemsSchema.isActive, options?.isActive ?? true));
  }

  const services = await executor
    .select()
    .from(catalogItemsSchema)
    .where(and(...conditions));

  const mappedServices = services
    .filter(service => !options?.includeRetired || service.isActive)
    .map(service => projectOrganizationService(service, organization?.country, options?.includeAppointmentTerms))
    .filter(service => !options?.category || service.category === options.category);

  return {
    services: mappedServices,
    business_category_id: organization?.businessCategoryId ?? null,
    ...(options?.includeRetired && {
      retired_service_ids: services.filter(service => !service.isActive)
        .map(service => service.id).sort((first, second) => first - second),
    }),
  };
}
