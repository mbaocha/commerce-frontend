'use server';

import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, staffSchema, staffServicesSchema } from '@/models/Schema';
import { lockServiceCatalogue, organizationServiceScope } from '@/services/serviceCategories';
import { supportsAppointments } from '@/services/serviceScheduling';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { getOrganization } from '@/utils/organization';

export async function saveStaff(staff: any[]) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false as const, error: 'Organization not found' };
    }

    return await db.transaction(async (tx) => {
      const lockedOrganization = await lockServiceCatalogue(tx, organization.id);
      const isServiceBusiness = getBusinessTypeForOrg(lockedOrganization) === 'services';
      // Get existing staff IDs for tracking what to delete
      const existingStaff = await tx
        .select({ id: staffSchema.id })
        .from(staffSchema)
        .where(eq(staffSchema.organizationId, organization.id));

      const existingStaffIds = new Set(existingStaff.map(s => s.id));

      const eligible = new Set<number>();
      const previous = new Map<number, number[]>();
      if (isServiceBusiness) {
        const catalogue = await tx.select().from(catalogItemsSchema).where(and(
          organizationServiceScope(organization.id),
          eq(catalogItemsSchema.isActive, true),
        ));
        for (const service of catalogue) {
          if (supportsAppointments(service.config)) {
            eligible.add(service.id);
          }
        }
        const existingAssignments = existingStaff.length
          ? await tx.select().from(staffServicesSchema)
            .where(inArray(staffServicesSchema.staffId, existingStaff.map(row => row.id)))
          : [];
        for (const { staffId, serviceId } of existingAssignments) {
          previous.set(staffId, [...(previous.get(staffId) ?? []), serviceId]);
        }
        if (staff.some(member => member.serviceIds?.some((id: number) =>
          !eligible.has(id) && !previous.get(member.id)?.includes(id)))) {
          return { success: false as const, error: 'Select available appointment services from this organization.' };
        }
      }

      const incomingStaffIds = new Set(
        staff.filter((m: any) => m.id != null).map((m: any) => m.id),
      );

      // Determine which staff to delete (existing but not in incoming list)
      const staffToDelete = existingStaff.filter(s => !incomingStaffIds.has(s.id));
      const staffToDeleteIds = staffToDelete.map(s => s.id);

      // Delete service assignments for staff being removed
      if (staffToDeleteIds.length > 0) {
        await tx
          .delete(staffServicesSchema)
          .where(inArray(staffServicesSchema.staffId, staffToDeleteIds));
      }

      // Delete staff members being removed
      if (staffToDeleteIds.length > 0) {
        await tx
          .delete(staffSchema)
          .where(inArray(staffSchema.id, staffToDeleteIds));
      }

      // Process each staff member
      if (staff && staff.length > 0) {
        const staffToInsert: Array<typeof staffSchema.$inferInsert> = [];
        const staffToUpdate: Array<{ id: number; data: typeof staffSchema.$inferInsert }> = [];
        const serviceAssignmentsMap = new Map<number, number[]>(); // Map staffId -> serviceIds

        staff.forEach((member: any) => {
          const staffData = {
            organizationId: organization.id,
            name: member.name,
            role: '', // Keep role field for backward compatibility but set empty
            workStartTime: member.workStart || null,
            workEndTime: member.workEnd || null,
            breakStartTime: member.breakStart || null,
            breakEndTime: member.breakEnd || null,
            isAvailable: member.available ?? true,
          };

          if (member.id && existingStaffIds.has(member.id)) {
            // Update existing staff
            staffToUpdate.push({ id: member.id, data: staffData });
            const selected = Array.isArray(member.serviceIds) ? member.serviceIds : [];
            const hidden = (previous.get(member.id) ?? []).filter(id => !eligible.has(id));
            serviceAssignmentsMap.set(member.id, [...new Set([...selected, ...hidden])]);
          } else {
            // New staff - will insert and get ID
            staffToInsert.push(staffData);
          }
        });

        // Update existing staff
        for (const { id, data } of staffToUpdate) {
          await tx
            .update(staffSchema)
            .set(data)
            .where(eq(staffSchema.id, id));

          // Update service assignments for this staff member
          // First, delete existing assignments
          await tx
            .delete(staffServicesSchema)
            .where(eq(staffServicesSchema.staffId, id));

          // Then insert new assignments (only if any exist)
          const serviceIds = serviceAssignmentsMap.get(id);

          if (serviceIds && serviceIds.length > 0) {
            const assignments = serviceIds.map(serviceId => ({
              staffId: id,
              serviceId,
            }));

            await tx.insert(staffServicesSchema).values(assignments);
          }
        }

        // Insert new staff and get IDs
        if (staffToInsert.length > 0) {
          const insertedStaff = await tx
            .insert(staffSchema)
            .values(staffToInsert)
            .returning({ id: staffSchema.id });

          // Insert service assignments for new staff
          const serviceAssignments: Array<{ staffId: number; serviceId: number }> = [];
          let insertIndex = 0;
          staff.forEach((member: any) => {
            if (!member.id || !existingStaffIds.has(member.id)) {
              // This is a new staff member
              const staffId = insertedStaff[insertIndex]?.id;
              if (staffId && member.serviceIds && Array.isArray(member.serviceIds) && member.serviceIds.length > 0) {
                member.serviceIds.forEach((serviceId: number) => {
                  serviceAssignments.push({ staffId, serviceId });
                });
              }
              insertIndex++;
            }
          });

          if (serviceAssignments.length > 0) {
            await tx.insert(staffServicesSchema).values(serviceAssignments);
          }
        }
      }

      return {
        success: true as const,
        message: 'Staff saved successfully',
      };
    });
  } catch (error) {
    console.error('Error saving staff:', error);
    return {
      success: false as const,
      error: error instanceof Error ? error.message : 'Failed to save staff',
    };
  }
}

export async function loadStaff() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true as const, data: [] };
    }

    // Load staff with their service assignments
    const staff = await db
      .select({
        id: staffSchema.id,
        name: staffSchema.name,
        workStartTime: staffSchema.workStartTime,
        workEndTime: staffSchema.workEndTime,
        breakStartTime: staffSchema.breakStartTime,
        breakEndTime: staffSchema.breakEndTime,
        isAvailable: staffSchema.isAvailable,
        serviceId: staffServicesSchema.serviceId,
      })
      .from(staffSchema)
      .leftJoin(staffServicesSchema, eq(staffSchema.id, staffServicesSchema.staffId))
      .where(eq(staffSchema.organizationId, organization.id));

    // Group service IDs by staff member
    const staffMap = new Map<number, {
      id: number;
      name: string;
      serviceIds: number[];
      workStart: string | null;
      workEnd: string | null;
      breakStart: string | null;
      breakEnd: string | null;
      available: boolean;
    }>();

    staff.forEach((row) => {
      if (!staffMap.has(row.id)) {
        staffMap.set(row.id, {
          id: row.id,
          name: row.name,
          serviceIds: [],
          workStart: row.workStartTime,
          workEnd: row.workEndTime,
          breakStart: row.breakStartTime,
          breakEnd: row.breakEndTime,
          available: row.isAvailable,
        });
      }
      if (row.serviceId) {
        staffMap.get(row.id)!.serviceIds.push(row.serviceId);
      }
    });

    // Map database field names to form field names
    const mappedStaff = Array.from(staffMap.values()).map(member => ({
      id: member.id,
      name: member.name,
      serviceIds: member.serviceIds,
      workStart: member.workStart || '',
      workEnd: member.workEnd || '',
      breakStart: member.breakStart || '',
      breakEnd: member.breakEnd || '',
      available: member.available,
    }));

    return {
      success: true as const,
      data: mappedStaff,
    };
  } catch (error) {
    console.error('Error loading staff:', error);
    return {
      success: false as const,
      error: 'Failed to load staff',
    };
  }
}
