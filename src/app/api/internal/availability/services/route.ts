import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateServiceAvailabilityParams } from '@/libs/validation/availability';
import { findAvailableServiceSlots } from '@/services/serviceAvailability';

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const rawParams = Object.fromEntries(url.searchParams.entries());

    const parsed = validateServiceAvailabilityParams(rawParams);
    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await findAvailableServiceSlots(parsed.data);

    if ('violation' in result) {
      return fail(result.violation, 422);
    }

    return ok(result.data, 200, result.message ?? null);
  } catch (err) {
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
