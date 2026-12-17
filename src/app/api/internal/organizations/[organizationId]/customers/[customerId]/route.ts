import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateCustomerNameUpdate, validateCustomerScopedIds } from '@/libs/validation/customer';
import { updateCustomerName } from '@/services/customers';

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

type RouteContext = {
  params: Promise<{
    organizationId: string;
    customerId: string;
  }>;
};

export async function PATCH(request: Request, context: RouteContext) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const params = await context.params;
    const parsedIds = validateCustomerScopedIds({
      organization_id: params.organizationId,
      customer_id: params.customerId,
    });

    if (!parsedIds.success) {
      const message = formatValidationMessage(parsedIds.error);
      return fail(message, 422, parsedIds.error.flatten());
    }

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return fail('Invalid JSON payload', 400);
    }

    const parsedBody = validateCustomerNameUpdate(payload);

    if (!parsedBody.success) {
      const message = formatValidationMessage(parsedBody.error);
      return fail(message, 422, parsedBody.error.flatten());
    }

    const customer = await updateCustomerName({
      organizationId: parsedIds.data.organizationId,
      customerId: parsedIds.data.customerId,
      name: parsedBody.data.name,
    });

    if (!customer) {
      return fail('Customer not found', 404);
    }

    return ok({ customer });
  } catch (err) {
    return errorResponse(err);
  }
}
