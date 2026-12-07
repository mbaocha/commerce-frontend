import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, staffSchema, staffServicesSchema } from '@/models/Schema';

export type OrganizationStaffResult = {
  id: number;
  name: string;
  role: string;
  gender: string | null;
  photo: string | null;
  services: Array<{
    id: number;
    name: string;
  }>;
};

export async function getOrganizationStaff(
  organizationId: number,
  options?: {
    role?: string;
    isAvailable?: boolean;
  },
  executor: Pick<typeof db, "select"> = db,
): Promise<OrganizationStaffResult[]> {
  const conditions = [eq(staffSchema.organizationId, organizationId)];

  if (options?.role) {
    conditions.push(eq(staffSchema.role, options.role));
  }

  if (options?.isAvailable !== undefined) {
    conditions.push(eq(staffSchema.isAvailable, options.isAvailable));
  }

  const staffMembers = await executor
    .select()
    .from(staffSchema)
    .where(and(...conditions));

  const staffIds = staffMembers.map(s => s.id);

  // Get service assignments via junction table
  const serviceAssignments = staffIds.length > 0
    ? await executor
      .select({
        staffId: staffServicesSchema.staffId,
        serviceId: catalogItemsSchema.id,
        serviceName: catalogItemsSchema.name,
      })
      .from(staffServicesSchema)
      .innerJoin(catalogItemsSchema, eq(staffServicesSchema.serviceId, catalogItemsSchema.id))
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organizationId),
          eq(catalogItemsSchema.type, 'service'),
          eq(catalogItemsSchema.isActive, true),
        ),
      )
    : [];

  // Build staff-to-services map
  const staffToServices = new Map<number, OrganizationStaffResult['services']>();
  serviceAssignments.forEach((assignment) => {
    if (!staffToServices.has(assignment.staffId)) {
      staffToServices.set(assignment.staffId, []);
    }
    staffToServices.get(assignment.staffId)!.push({
      id: assignment.serviceId,
      name: assignment.serviceName ?? '',
    });
  });

  return staffMembers.map(staff => ({
    id: staff.id,
    name: staff.name,
    role: staff.role || '', // Keep for backward compatibility but can be empty
    gender: null, // Not in schema yet
    photo: null, // Not in schema yet
    services: staffToServices.get(staff.id) ?? [],
  }));
}
