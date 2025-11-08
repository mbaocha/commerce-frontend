import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateLodgingAvailabilityParams } from '@/libs/validation/availability';
import { findAvailableLodging } from '@/services/lodgingAvailability';

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const rawParams = Object.fromEntries(url.searchParams.entries());

    const parsed = validateLodgingAvailabilityParams(rawParams);
    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await findAvailableLodging(parsed.data);

    if (result.violation) {
      return fail(result.violation, 422);
    }

    const { rooms, message } = result;
    return ok({ rooms }, 200, message ?? null);
  } catch (err) {
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
