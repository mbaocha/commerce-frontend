import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getOrganization } from '@/utils/organization';
import { db } from '@/libs/DB';
import { cancellationsSchema, bookingsSchema } from '@/models/Schema';
import { eq, and, desc } from 'drizzle-orm';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return fail('Organization not found', 404);
    }

    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    // If bookingCode is numeric, it's actually a bookingId
    const numericId = parseInt(bookingCode, 10);
    let bookingId: number;

    if (!isNaN(numericId) && String(numericId) === bookingCode) {
      bookingId = numericId;
    } else {
      // TODO: Look up booking by code if needed
      return fail('Booking ID is required for non-numeric booking codes', 400);
    }

    // First, get the booking to know its bookingType
    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        status: bookingsSchema.status,
        bookingType: bookingsSchema.bookingType,
        updatedAt: bookingsSchema.updatedAt,
        createdAt: bookingsSchema.createdAt,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id)
        )
      )
      .limit(1);

    if (!booking) {
      return fail('Booking not found', 404);
    }

    // Fetch the latest cancellation for this booking (with bookingType filter for unique constraint)
    let cancellationRows = await db
      .select({ id: cancellationsSchema.id })
      .from(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.organizationId, organization.id),
          eq(cancellationsSchema.bookingType, booking.bookingType),
          eq(cancellationsSchema.bookingId, bookingId)
        )
      )
      .orderBy(desc(cancellationsSchema.cancelledAt))
      .limit(1);

    // If no cancellation record exists, check if booking is cancelled and auto-create one
    if (cancellationRows.length === 0 || !cancellationRows[0]) {
      const normalizedStatus = booking.status.toLowerCase();
      // Auto-create cancellation record for cancelled/no-show bookings
      if (['cancelled', 'no-show', 'no_show'].includes(normalizedStatus)) {
        const [newCancellation] = await db
          .insert(cancellationsSchema)
          .values({
            organizationId: organization.id,
            bookingType: booking.bookingType,
            bookingId,
            cancellationType: normalizedStatus === 'no-show' || normalizedStatus === 'no_show' ? 'no_show' : 'cancelled',
            reason: 'Auto-created for refund processing',
            cancelledAt: booking.updatedAt || booking.createdAt || new Date(),
            notes: 'Cancellation record auto-created when fetching cancellation for cancelled booking',
            refundStatus: 'not_applicable',
          })
          .returning();

        if (newCancellation) {
          return ok({ cancellation_id: newCancellation.id, auto_created: true });
        }
      }

      return ok({ cancellation_id: null });
    }

    return ok({ cancellation_id: cancellationRows[0].id });
  } catch (err) {
    console.error('[GetCancellation] Error:', err);
    
    if (err instanceof Error) {
      return fail(err.message, 422);
    }

    return errorResponse(err);
  }
}

