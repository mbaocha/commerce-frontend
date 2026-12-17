import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateServiceAvailabilityParams } from '@/libs/validation/availability';
import { findAvailableServiceSlots } from '@/services/serviceAvailability';
import { formatAvailabilitySlots, getOrganizationTimezone } from '@/utils/whatsapp-formatting';

export async function GET(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const url = new URL(request.url);
    const rawParams = Object.fromEntries(url.searchParams.entries());
    const formatWhatsApp = url.searchParams.get('format') === 'whatsapp';

    const parsed = validateServiceAvailabilityParams(rawParams);
    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await findAvailableServiceSlots(parsed.data);

    if ('violation' in result) {
      const data = result.violation.code ? { code: result.violation.code } : null;
      return fail(result.violation.message, 422, data);
    }

    const responseData: typeof result.data & { formatted?: string; formatted_slots?: any[]; tenant_context?: any } = { ...result.data };

    // Presentation concern: formatting is kept for backward compatibility.
    // TODO: move WhatsApp formatting to a higher-level template/orchestration layer.
    if (formatWhatsApp && result.data.available_slots) {
      const timezone = await getOrganizationTimezone(parsed.data.organizationId);
      const formatted = formatAvailabilitySlots(
        result.data.available_slots,
        result.data.date ?? result.data.available_slots[0]?.start_time ?? new Date().toISOString(),
        timezone,
        result.data.available_slots[0]?.staff?.name ?? null,
      );

      responseData.formatted = formatted.formatted;
      responseData.formatted_slots = formatted.slots;
    }

    return ok(responseData, 200, result.message ?? null);
  } catch (err) {
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
