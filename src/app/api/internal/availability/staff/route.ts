import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateStaffAvailabilityQuery } from '@/libs/validation/staff-availability';
import { getStaffAvailability } from '@/services/staffAvailability';
import { formatAvailabilitySlots, getOrganizationTimezone } from '@/utils/whatsapp-formatting';

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const rawParams = Object.fromEntries(url.searchParams.entries());
    const formatWhatsApp = url.searchParams.get('format') === 'whatsapp';

    const parsed = validateStaffAvailabilityQuery(rawParams);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await getStaffAvailability(parsed.data);

    // Add WhatsApp formatting if requested
    if (formatWhatsApp) {
      const timezone = await getOrganizationTimezone(parsed.data.organizationId);
      const formattedStaff = result.staff.map(staff => {
        if (staff.availability.available_slots.length === 0) {
          return {
            ...staff,
            formatted: `No available slots for ${staff.name} on ${result.date}.`,
          };
        }

        // Convert HH:MM format slots to ISO strings for formatting
        const slots = staff.availability.available_slots.map(slot => {
          const [hoursStr, minutesStr] = slot.start_time.split(':');
          const hours = Number(hoursStr) || 0;
          const minutes = Number(minutesStr) || 0;
          const date = new Date(parsed.data.date);
          date.setHours(hours, minutes, 0, 0);
          return {
            start_time: date.toISOString(),
            end_time: slot.end_time,
            staff: { id: staff.id, name: staff.name },
          };
        });

        const formatted = formatAvailabilitySlots(
          slots,
          result.date,
          timezone,
          staff.name,
        );

        return {
          ...staff,
          formatted: formatted.formatted,
          formatted_slots: formatted.slots,
        };
      });

      return ok({
        ...result,
        staff: formattedStaff,
      }, 200);
    }

    return ok(result, 200);
  } catch (err) {
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

