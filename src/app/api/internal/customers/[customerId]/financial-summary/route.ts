import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { getCustomerFinancialSummary } from '@/services/customerFinancialSummary';

type RouteContext = {
  params: Promise<{
    customerId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const params = await context.params;
    const customerIdRaw = params.customerId;

    if (!customerIdRaw) {
      return fail('customer_id is required.', 400);
    }

    const customerId = Number(customerIdRaw);
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return fail('customer_id must be a positive integer.', 422);
    }

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const summary = await getCustomerFinancialSummary(organizationId, customerId);

    if (!summary) {
      return fail('Customer not found.', 404);
    }

    return ok(summary, 200);
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
