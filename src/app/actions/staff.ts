'use server';

import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { staffSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function saveStaff(staff: any[]) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Delete existing staff
    await db
      .delete(staffSchema)
      .where(eq(staffSchema.organizationId, organization.id));

    // Insert new staff
    if (staff && staff.length > 0) {
      const staffToInsert = staff.map((member: any) => ({
        organizationId: organization.id,
        name: member.name,
        role: member.role,
        workStartTime: member.workStart,
        workEndTime: member.workEnd,
        breakStartTime: member.breakStart,
        breakEndTime: member.breakEnd,
        isAvailable: member.available,
      }));

      await db.insert(staffSchema).values(staffToInsert);
      console.log(`Inserted ${staffToInsert.length} staff members`);
    }

    return {
      success: true,
      message: 'Staff saved successfully',
    };
  } catch (error) {
    console.error('Error saving staff:', error);
    return {
      success: false,
      error: 'Failed to save staff',
    };
  }
}

export async function loadStaff() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }

    const staff = await db
      .select()
      .from(staffSchema)
      .where(eq(staffSchema.organizationId, organization.id));

    // Map database field names to form field names
    const mappedStaff = staff.map(member => ({
      name: member.name,
      role: member.role,
      workStart: member.workStartTime,
      workEnd: member.workEndTime,
      breakStart: member.breakStartTime,
      breakEnd: member.breakEndTime,
      available: member.isAvailable,
    }));

    return {
      success: true,
      data: mappedStaff,
    };
  } catch (error) {
    console.error('Error loading staff:', error);
    return {
      success: false,
      error: 'Failed to load staff',
    };
  }
}
