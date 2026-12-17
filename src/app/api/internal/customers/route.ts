import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateCustomerCreation, validateCustomerRegistration } from '@/libs/validation/customer';
import { createCustomerOnly, upsertCustomer } from '@/services/customers';

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

export async function POST(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const payload = await request.json();
    if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'create_only')) {
      const creation = validateCustomerCreation(payload);
      if (!creation.success) {
        return fail('Invalid customer creation request', 422);
      }

      try {
        const customer = await createCustomerOnly(creation.data.create_only);
        return customer ? ok({ customer }, 201) : fail('Customer creation conflict', 409);
      } catch {
        // A lost response cannot establish whether the insert committed.
        return fail('Could not verify customer creation', 500);
      }
    }

    const parsed = validateCustomerRegistration(payload);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await upsertCustomer(parsed.data);
    return ok({ customer: result.customer }, 201);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }

    return errorResponse(err);
  }
}
