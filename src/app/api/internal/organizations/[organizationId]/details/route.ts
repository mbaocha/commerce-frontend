import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getOrganizationDetails } from '@/services/organizationDetails';

function parseOrganizationId(raw: string) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

type RouteContext = {
  params: Promise<{
    organizationId: string;
  }>;
};

export async function GET(_request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const organizationId = parseOrganizationId(params.organizationId);

    if (!organizationId) {
      return fail('organization_id must be a positive integer', 422);
    }

    const details = await getOrganizationDetails(organizationId);

    if (!details) {
      return fail('Organization not found', 404);
    }

    return ok({
      organization: details.organization,
      catalog: details.catalog,
      availability: details.availability,
    });
  } catch (err) {
    console.error('[GET /api/internal/organizations/[id]/details] Error:', err);
    if (err instanceof Error) {
      console.error('Error message:', err.message);
      console.error('Error stack:', err.stack);
    }
    return errorResponse(err);
  }
}
