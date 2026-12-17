import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateCustomerLookup } from '@/libs/validation/customer';
import { getCustomerByContact } from '@/services/customers';

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

type RouteContext = {
  params: Promise<{
    organizationId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const params = await context.params;

    const url = new URL(request.url);

    const rawParams = {
      organization_id: params.organizationId,
      phone: url.searchParams.get('phone') ?? undefined,
      email: url.searchParams.get('email') ?? undefined,
    };

    const parsed = validateCustomerLookup(rawParams);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const customer = await getCustomerByContact(parsed.data);

    if (!customer) {
      return fail('Customer not found', 404);
    }

    return ok({ customer });
  } catch (err) {
    return errorResponse(err);
  }
}
