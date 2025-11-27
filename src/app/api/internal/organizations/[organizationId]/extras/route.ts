import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getOrganizationExtras } from '@/services/organizationExtras';

type RouteContext = {
  params: Promise<{
    organizationId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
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
    const category = url.searchParams.get('category') ?? undefined;
    const isActiveRaw = url.searchParams.get('is_active');
    const isActive = isActiveRaw !== null ? isActiveRaw === 'true' : undefined;

    const extras = await getOrganizationExtras(organizationId, {
      category,
      isActive,
    });

    return ok({ extras }, 200);
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

