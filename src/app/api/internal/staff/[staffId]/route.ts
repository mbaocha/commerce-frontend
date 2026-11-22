import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getStaffDetails } from '@/services/staffDetails';

type RouteContext = {
  params: Promise<{
    staffId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const staffIdRaw = params.staffId;

    if (!staffIdRaw) {
      return fail('staff_id is required.', 400);
    }

    const staffId = Number(staffIdRaw);
    if (!Number.isInteger(staffId) || staffId <= 0) {
      return fail('staff_id must be a positive integer.', 422);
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

    const staffDetails = await getStaffDetails(organizationId, staffId);

    if (!staffDetails) {
      return fail('Staff not found.', 404);
    }

    return ok(staffDetails, 200);
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

