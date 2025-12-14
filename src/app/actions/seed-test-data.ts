'use server';

import { auth } from '@clerk/nextjs/server';
import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationsSchema,
  paymentsSchema,
  staffSchema,
} from '@/models/Schema';

async function getOrganization() {
  const { userId } = await auth();
  if (!userId) {
    throw new Error('Unauthorized');
  }

  const [organization] = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.userId, userId))
    .limit(1);

  if (!organization) {
    throw new Error('Organization not found');
  }

  return organization;
}

export async function seedTestAppointmentData() {
  try {
    const organization = await getOrganization();

    // Get first service and staff (required for appointments)
    const [firstService] = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
        ),
      )
      .limit(1);

    const [firstStaff] = await db
      .select()
      .from(staffSchema)
      .where(eq(staffSchema.organizationId, organization.id))
      .limit(1);

    if (!firstService || !firstStaff) {
      return {
        success: false,
        error: 'Please create at least one service and one staff member first',
      };
    }

    // Create test customers
    const testCustomers = [
      { name: 'Sarah Wilson', email: 'sarah@example.com', phone: '+1234567890' },
      { name: 'Mike Chen', email: 'mike@example.com', phone: '+1234567891' },
      { name: 'Emma Davis', email: 'emma@example.com', phone: '+1234567892' },
      { name: 'Alex Brown', email: 'alex@example.com', phone: '+1234567893' },
      { name: 'Lisa Garcia', email: 'lisa@example.com', phone: '+1234567894' },
      { name: 'David Park', email: 'david@example.com', phone: '+1234567895' },
    ];

    // Get existing customers
    const allCustomers = await db
      .select()
      .from(customersSchema)
      .where(eq(customersSchema.organizationId, organization.id));

    // Create test customers if they don't exist
    const customers: typeof allCustomers = [];
    for (const testCustomer of testCustomers) {
      const exists = allCustomers.find(c => c.name === testCustomer.name);

      if (exists) {
        customers.push(exists);
      } else {
        // Insert new customer
        await db
          .insert(customersSchema)
          .values({
            organizationId: organization.id,
            name: testCustomer.name,
            email: testCustomer.email,
            phone: testCustomer.phone,
          });

        // Get the inserted customer
        const [newCustomer] = await db
          .select()
          .from(customersSchema)
          .where(eq(customersSchema.organizationId, organization.id))
          .orderBy(customersSchema.id)
          .limit(1);

        if (newCustomer && !customers.find(c => c.id === newCustomer.id)) {
          // Get the most recently inserted customer
          const recentCustomers = await db
            .select()
            .from(customersSchema)
            .where(eq(customersSchema.organizationId, organization.id))
            .orderBy(customersSchema.id);

          const latest = recentCustomers[recentCustomers.length - 1];
          if (latest && !customers.find(c => c.id === latest.id)) {
            customers.push(latest);
          }
        }
      }
    }

    // If we still don't have enough, fetch all and use what we have
    const finalCustomers = await db
      .select()
      .from(customersSchema)
      .where(eq(customersSchema.organizationId, organization.id));

    // Use the customers we have, or reuse existing ones
    const customersToUse = customers.length >= 6
      ? customers.slice(0, 6)
      : finalCustomers.slice(0, 6);

    // Get today's date and create appointments for today
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Create test appointments with different payment statuses
    const testAppointments = [
      {
        // Completed, fully paid - counts toward revenue
        customerIndex: 0,
        time: '09:00:00',
        datetime: new Date(today.getTime() + 9 * 60 * 60 * 1000), // 9:00 AM
        totalAmount: '45.00',
        paidAmount: '45.00',
        balanceDue: '0.00',
        status: 'completed',
        catalogItemId: firstService.id,
      },
      {
        // Completed, fully paid - counts toward revenue
        customerIndex: 1,
        time: '10:30:00',
        datetime: new Date(today.getTime() + 10.5 * 60 * 60 * 1000), // 10:30 AM
        totalAmount: '25.00',
        paidAmount: '25.00',
        balanceDue: '0.00',
        status: 'completed',
        catalogItemId: firstService.id,
      },
      {
        // Completed, partial payment - outstanding balance
        customerIndex: 2,
        time: '12:00:00',
        datetime: new Date(today.getTime() + 12 * 60 * 60 * 1000), // 12:00 PM
        totalAmount: '120.00',
        paidAmount: '30.00',
        balanceDue: '90.00',
        status: 'completed',
        catalogItemId: firstService.id,
      },
      {
        // Upcoming, fully paid
        customerIndex: 3,
        time: '14:00:00',
        datetime: new Date(today.getTime() + 14 * 60 * 60 * 1000), // 2:00 PM
        totalAmount: '45.00',
        paidAmount: '45.00',
        balanceDue: '0.00',
        status: 'scheduled',
        catalogItemId: firstService.id,
      },
      {
        // Upcoming, partial payment - outstanding balance
        customerIndex: 4,
        time: '15:30:00',
        datetime: new Date(today.getTime() + 15.5 * 60 * 60 * 1000), // 3:30 PM
        totalAmount: '150.00',
        paidAmount: '50.00',
        balanceDue: '100.00',
        status: 'scheduled',
        catalogItemId: firstService.id,
      },
      {
        // Upcoming, no payment - outstanding balance
        customerIndex: 5,
        time: '16:30:00',
        datetime: new Date(today.getTime() + 16.5 * 60 * 60 * 1000), // 4:30 PM
        totalAmount: '25.00',
        paidAmount: '0.00',
        balanceDue: '25.00',
        status: 'scheduled',
        catalogItemId: firstService.id,
      },
    ];

    const createdBookings: Array<typeof bookingsSchema.$inferSelect> = [];
    for (const apt of testAppointments) {
      const customer = customersToUse[apt.customerIndex];
      if (!customer) {
        continue;
      }

      const [existingBooking] = await db
        .select({ id: bookingsSchema.id })
        .from(bookingsSchema)
        .where(
          and(
            eq(bookingsSchema.organizationId, organization.id),
            eq(bookingsSchema.bookingType, 'service'),
            eq(bookingsSchema.startsAt, apt.datetime),
            eq(bookingsSchema.staffId, firstStaff.id),
          ),
        )
        .limit(1);

      if (existingBooking) {
        continue;
      }

      const durationMinutes = 60;
      const endsAt = new Date(apt.datetime.getTime() + durationMinutes * 60 * 1000);
      const totalAmountNum = Number.parseFloat(apt.totalAmount);
      const paidAmountNum = Number.parseFloat(apt.paidAmount);
      const computedBalance = Math.max(totalAmountNum - paidAmountNum, 0);

      const bookingCode = `SEED-${apt.time.replace(/:/g, '')}`;
      const meta = {
        booking_code: bookingCode,
        seed_source: 'seedTestAppointmentData',
        service_time: apt.time,
        duration_minutes: durationMinutes,
      } as Record<string, unknown>;

      const [newBooking] = await db
        .insert(bookingsSchema)
        .values({
          organizationId: organization.id,
          customerId: customer.id,
          catalogItemId: apt.catalogItemId,
          bookingType: 'service',
          status: apt.status,
          startsAt: apt.datetime,
          endsAt,
          totalAmount: totalAmountNum.toFixed(2),
          paidAmount: paidAmountNum.toFixed(2),
          balanceDue: computedBalance.toFixed(2),
          notes: null,
          meta,
          staffId: firstStaff.id,
          roomId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();

      if (newBooking) {
        createdBookings.push(newBooking);

        if (paidAmountNum > 0) {
          await db.insert(paymentsSchema).values({
            organizationId: organization.id,
            bookingType: 'service',
            bookingId: newBooking.id,
            amount: paidAmountNum.toFixed(2),
            amountMinor: Math.round(paidAmountNum * 100),
            currency: 'GBP',
            paymentMethod: 'cash',
            paymentDate: apt.datetime,
            reference: bookingCode,
            status: 'succeeded',
          });
        }
      }
    }

    // Calculate expected values
    const completedPaid = testAppointments
      .filter(apt => apt.status === 'completed')
      .reduce((sum, apt) => sum + Number.parseFloat(apt.paidAmount), 0);

    const outstanding = testAppointments
      .filter(apt => Number.parseFloat(apt.balanceDue) > 0)
      .reduce((sum, apt) => sum + Number.parseFloat(apt.balanceDue), 0);

    return {
      success: true,
      message: `Created ${createdBookings.length} test bookings`,
      data: {
        customersCreated: customersToUse.length,
        bookingsCreated: createdBookings.length,
        expectedRevenue: completedPaid,
        expectedOutstanding: outstanding,
      },
    };
  } catch (error) {
    console.error('Error seeding test data:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to seed test data',
    };
  }
}
