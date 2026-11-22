import { sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { catalogItemsSchema } from '@/models/Schema';
import { getOrganizationExtras } from '@/services/organizationExtras';
import { getRoomTypes } from '@/services/roomTypes';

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
    const isActiveRaw = url.searchParams.get('is_active');
    const isActive = isActiveRaw !== null ? isActiveRaw === 'true' : undefined;
    const roomCategory = url.searchParams.get('room_category') ?? undefined;
    const extraCategory = url.searchParams.get('extra_category') ?? undefined;

    const [roomTypesResult, extrasResult, maxUpdatedRow] = await Promise.all([
      getRoomTypes(organizationId, {
        isActive,
        category: roomCategory,
      }),
      getOrganizationExtras(organizationId, {
        isActive,
        category: extraCategory,
      }),
      db
        .select({
          maxUpdatedAt: sql<string>`max(${catalogItemsSchema.updatedAt})`,
        })
        .from(catalogItemsSchema)
        .where(sql`${catalogItemsSchema.organizationId} = ${organizationId}`),
    ]);

    const maxUpdatedAtRaw = maxUpdatedRow?.[0]?.maxUpdatedAt ?? null;
    const catalogLastUpdated = maxUpdatedAtRaw
      ? new Date(maxUpdatedAtRaw).toISOString()
      : null;
    const businessCategoryId = roomTypesResult.business_category_id ?? extrasResult.business_category_id ?? null;

    return ok(
      {
        catalog_last_updated_at: catalogLastUpdated,
        business_category_id: businessCategoryId,
        rooms: roomTypesResult.room_types,
        extras: extrasResult.extras,
      },
      200,
    );
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
