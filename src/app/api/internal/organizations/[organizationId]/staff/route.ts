import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { getOrganizationStaff } from '@/services/organizationStaff';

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
    const organizationIdRaw = params.organizationId;

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const url = new URL(request.url);
    const role = url.searchParams.get('role') ?? undefined;
    const isActiveRaw = url.searchParams.get('is_available');
    const isAvailable = isActiveRaw !== null ? isActiveRaw === 'true' : undefined;

    const staff = await getOrganizationStaff(organizationId, {
      role,
      isAvailable,
    });

    return ok({ staff }, 200);
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
