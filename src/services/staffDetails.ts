import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingsSchema, catalogItemsSchema, staffSchema } from '@/models/Schema';

export type StaffDetailsResult = {
  id: number;
  name: string;
  role: string;
  work_start_time: string | null;
  work_end_time: string | null;
  break_start_time: string | null;
  break_end_time: string | null;
  is_available: boolean;
  services: Array<{
    id: number;
    name: string;
    category: string | null;
    duration_minutes: number | null;
  }>;
  bio: string | null;
  photo: string | null;
  skills: string[];
};

export async function getStaffDetails(
  organizationId: number,
  staffId: number,
): Promise<StaffDetailsResult | null> {
  const [staff] = await db
    .select()
    .from(staffSchema)
    .where(
      and(
        eq(staffSchema.id, staffId),
        eq(staffSchema.organizationId, organizationId),
      ),
    )
    .limit(1);

  if (!staff) {
    return null;
  }

  // Find services this staff member can perform (by role matching)
  // Services have a role field in config that matches staff.role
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

  // Filter services where config.role matches staff.role
  const staffServices = allServices
    .filter(service => {
      const config = (service.config ?? {}) as Record<string, unknown>;
      const serviceRole = config.role as string | undefined;
      return serviceRole && serviceRole.trim() === staff.role.trim();
    })
    .map(service => {
      const config = (service.config ?? {}) as Record<string, unknown>;
      return {
        id: service.id,
        name: service.name ?? '',
        category: (config.category as string) ?? null,
        duration_minutes: (config.durationMinutes ?? config.duration_minutes) as number | null,
      };
    });

  // Also check bookings to find services this staff has actually performed
  const bookingsWithServices = await db
    .select({
      serviceId: catalogItemsSchema.id,
      serviceName: catalogItemsSchema.name,
      serviceConfig: catalogItemsSchema.config,
    })
    .from(bookingsSchema)
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        eq(bookingsSchema.staffId, staffId),
        eq(catalogItemsSchema.type, 'service'),
      ),
    )
    .groupBy(catalogItemsSchema.id, catalogItemsSchema.name, catalogItemsSchema.config);

  // Merge services from role matching and actual bookings
  const serviceMap = new Map<number, StaffDetailsResult['services'][0]>();
  
  staffServices.forEach(service => {
    serviceMap.set(service.id, service);
  });

  bookingsWithServices.forEach(booking => {
    if (!serviceMap.has(booking.serviceId)) {
      const config = (booking.serviceConfig ?? {}) as Record<string, unknown>;
      serviceMap.set(booking.serviceId, {
        id: booking.serviceId,
        name: booking.serviceName ?? '',
        category: (config.category as string) ?? null,
        duration_minutes: (config.durationMinutes ?? config.duration_minutes) as number | null,
      });
    }
  });

  return {
    id: staff.id,
    name: staff.name,
    role: staff.role,
    work_start_time: staff.workStartTime ?? null,
    work_end_time: staff.workEndTime ?? null,
    break_start_time: staff.breakStartTime ?? null,
    break_end_time: staff.breakEndTime ?? null,
    is_available: staff.isAvailable ?? true,
    services: Array.from(serviceMap.values()),
    bio: null, // Not in schema yet
    photo: null, // Not in schema yet
    skills: [], // Not in schema yet - could be derived from services
  };
}

