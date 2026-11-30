import { assertInternalServiceAuth } from '@/libs/internalAuth';
import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateCustomerRegistration } from '@/libs/validation/customer';
import { upsertCustomer } from '@/services/customers';

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

export async function POST(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) return authError;

  try {
    const payload = await request.json();
    const parsed = validateCustomerRegistration(payload);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await upsertCustomer(parsed.data);
    return ok({ customer: result.customer }, 201);
  } catch (err) {
    console.error('[POST /api/internal/customers] Error:', err);
    if (err instanceof Error) {
      console.error('Error message:', err.message);
      console.error('Error stack:', err.stack);
    }
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }

    return errorResponse(err);
  }
}
