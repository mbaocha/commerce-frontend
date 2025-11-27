import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, staffSchema } from '@/models/Schema';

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
): Promise<OrganizationStaffResult[]> {
  const conditions = [eq(staffSchema.organizationId, organizationId)];

  if (options?.role) {
    conditions.push(eq(staffSchema.role, options.role));
  }

  if (options?.isAvailable !== undefined) {
    conditions.push(eq(staffSchema.isAvailable, options.isAvailable));
  }

  const staffMembers = await db
    .select()
    .from(staffSchema)
    .where(and(...conditions));

  // Get all services to match by role
  const allServices = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.organizationId, organizationId),
        eq(catalogItemsSchema.type, 'service'),
        eq(catalogItemsSchema.isActive, true),
      ),
    );

  // Build role-to-services map
  const roleToServices = new Map<string, OrganizationStaffResult['services']>();
  allServices.forEach(service => {
    const config = (service.config ?? {}) as Record<string, unknown>;
    const serviceRole = (config.role as string)?.trim();
    if (serviceRole) {
      if (!roleToServices.has(serviceRole)) {
        roleToServices.set(serviceRole, []);
      }
      roleToServices.get(serviceRole)!.push({
        id: service.id,
        name: service.name ?? '',
      });
    }
  });

  return staffMembers.map(staff => ({
    id: staff.id,
    name: staff.name,
    role: staff.role,
    gender: null, // Not in schema yet
    photo: null, // Not in schema yet
    services: roleToServices.get(staff.role.trim()) ?? [],
  }));
}

