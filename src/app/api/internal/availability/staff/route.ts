import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateStaffAvailabilityQuery } from '@/libs/validation/staff-availability';
import { getStaffAvailability } from '@/services/staffAvailability';

export async function GET(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const url = new URL(request.url);
    const rawParams = Object.fromEntries(url.searchParams.entries());
    const formatWhatsApp = url.searchParams.get('format') === 'whatsapp';

    const parsed = validateStaffAvailabilityQuery(rawParams);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    return ok(await getStaffAvailability(parsed.data, formatWhatsApp), 200);
  } catch (err) {
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
